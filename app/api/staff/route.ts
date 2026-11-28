import { NextRequest, NextResponse } from "next/server";
import { eq, desc, and, sql, count } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  staff,
  staffRanks,
  staffQualifications,
  staffCertifications,
  logEntries,
  documentHistory,
} from "@/lib/db/schema";
import { getTokenFromRequest, verifyToken, isAdminOrOfficeHolder } from "@/lib/auth";
import {
  uploadToS3,
  generateS3Key,
  S3_FOLDERS,
} from "@/lib/s3";
import { staffCreateSchema } from "@/lib/validations";
import { logError } from "@/lib/error-logger";

function generateId(): string {
  return crypto.randomUUID();
}

export async function GET(request: NextRequest) {
  try {
    const token = getTokenFromRequest(request);
    if (!token) {
      return NextResponse.json({ error: "You need to log in to access this." }, { status: 401 });
    }

    const user = verifyToken(token);
    if (!user) {
      return NextResponse.json({ error: "You need to log in to access this." }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const lgaIdParam = searchParams.get("lgaId");
    const commissionIdParam = searchParams.get("commissionId");
    if (lgaIdParam === "" || commissionIdParam === "") {
      return NextResponse.json({ error: "Invalid id." }, { status: 400 });
    }
    if (lgaIdParam && commissionIdParam) {
      return NextResponse.json(
        { error: "Filter by an LGA or a commission, not both." },
        { status: 400 }
      );
    }

    let whereCondition;
    if (user.role === "STAFF") {
      whereCondition = and(eq(staff.id, user.id), eq(staff.isExternal, false));
    } else if (commissionIdParam) {
      whereCondition = and(eq(staff.commissionId, commissionIdParam), eq(staff.isExternal, false));
    } else if (user.lgaId && !lgaIdParam) {
      whereCondition = and(eq(staff.lgaId, user.lgaId), eq(staff.isExternal, false));
    } else if (lgaIdParam) {
      whereCondition = and(eq(staff.lgaId, lgaIdParam), eq(staff.isExternal, false));
    } else {
      whereCondition = eq(staff.isExternal, false);
    }

    const staffList = await db.query.staff.findMany({
      where: whereCondition,
      with: {
        lga: true,
        commission: true,
        department: true,
        ranks: {
          with: {
            rank: true,
          },
        },
        qualifications: {
          with: {
            qualification: true,
          },
        },
        certifications: {
          with: {
            certification: true,
          },
        },
      },
      orderBy: [desc(staff.createdAt)],
    });

    const transformed = staffList.map((s) => ({
      ...s,
      rank: s.ranks.length > 0 ? s.ranks[0].rank : null,
      qualifications: s.qualifications.map((sq) => sq.qualification),
      certifications: s.certifications.map((sc) => sc.certification),
    }));

    return NextResponse.json(transformed);
  } catch (error) {
    const token = getTokenFromRequest(request);
    const user = token ? verifyToken(token) : null;
    await logError({
      source: "api/staff",
      message: error instanceof Error ? error.message : "Unknown error",
      stack: error instanceof Error ? error.stack : undefined,
      request,
      userId: user?.id,
      userRole: user?.role,
    });
    return NextResponse.json(
      { error: "Couldn't load staff records right now. Please try again." },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const token = getTokenFromRequest(request);
    if (!token) {
      return NextResponse.json({ error: "You need to log in to access this." }, { status: 401 });
    }

    const user = verifyToken(token);
    if (!user) {
      return NextResponse.json({ error: "You need to log in to access this." }, { status: 401 });
    }

    if (!isAdminOrOfficeHolder(user)) {
      return NextResponse.json({ error: "You don't have permission to do this." }, { status: 403 });
    }

    const contentType = request.headers.get("content-type") || "";
    let body: any;
    let documentFile: File | null = null;

    if (contentType.includes("multipart/form-data")) {
      const formData = await request.formData();
      const dataStr = formData.get("data") as string | null;
      if (!dataStr) {
        return NextResponse.json({ error: "Missing form data" }, { status: 400 });
      }
      try {
        body = JSON.parse(dataStr);
      } catch {
        return NextResponse.json({ error: "Invalid JSON in form data" }, { status: 400 });
      }
      const doc = formData.get("document");
      if (doc instanceof File) {
        documentFile = doc;
      }
    } else {
      body = await request.json();
    }

    if (documentFile && documentFile.size > 10 * 1024 * 1024) {
      return NextResponse.json({ error: "File size must be less than 10MB" }, { status: 400 });
    }

    const parsed = staffCreateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0].message }, { status: 400 });
    }

    const {
      lgaId,
      commissionId,
      homeLga,
      name,
      sex,
      departmentId,
      sgl = 0,
      dateOfBirth,
      dateOfFirstAppt,
      dateOfConf,
      dateOfPresentAppt,
      phoneNumber,
      remark,
    } = parsed.data;

    const duplicatePhone = await db
      .select({ id: staff.id })
      .from(staff)
      .where(sql`ltrim(${staff.phoneNumber}, '0') = ltrim(${phoneNumber}, '0')`)
      .limit(1);
    if (duplicatePhone.length > 0) {
      return NextResponse.json(
        { error: "That phone number is already used by another staff member." },
        { status: 409 }
      );
    }

    // The staff form does not ask for a serial number. The database requires
    // one, so derive the next value the same way the bulk import does.
    let serialNumber = body.serialNumber;
    if (serialNumber === undefined || serialNumber === null || serialNumber === "" || Number.isNaN(Number(serialNumber))) {
      const [{ max }] = await db
        .select({ max: sql<number>`coalesce(max(${staff.serialNumber}), 0)` })
        .from(staff);
      serialNumber = Number(max) + 1;
    }
    const staffRole = body.role ?? "STAFF";
    const yearsExperience = body.yearsExperience;
    const rankId = body.rankId;
    const qualificationIds = body.qualificationIds ?? [];

    let documentUrl: string | null = null;
    if (documentFile) {
      const buffer = Buffer.from(await documentFile.arrayBuffer());
      const key = generateS3Key(S3_FOLDERS.STAFF_DOCUMENTS, documentFile.name);
      documentUrl = await uploadToS3(buffer, key, documentFile.type || "application/pdf");
    }

    const staffId = generateId();

    const [newStaff] = await db
      .insert(staff)
      .values({
        id: staffId,
        lgaId: lgaId || null,
        commissionId: commissionId || null,
        homeLga: homeLga || null,
        serialNumber,
        name,
        sex,
        departmentId,
        role: staffRole as "STAFF" | "ADMIN",
        sgl,
        dateOfBirth: new Date(dateOfBirth),
        dateOfFirstAppt: new Date(dateOfFirstAppt),
        dateOfConf: dateOfConf ? new Date(dateOfConf) : null,
        dateOfPresentAppt: dateOfPresentAppt ? new Date(dateOfPresentAppt) : null,
        phoneNumber,
        documentUrl,
        remark,
        yearsExperience: yearsExperience || null,
      })
      .returning();

    if (documentUrl) {
      await db.insert(documentHistory).values({
        id: generateId(),
        staffId,
        documentUrl,
        uploadedBy: user.id,
        reason: "Initial upload",
      });
    }

    if (rankId) {
      await db.insert(staffRanks).values({
        id: generateId(),
        staffId,
        rankId,
      });
    }

    for (const qualId of qualificationIds) {
      await db.insert(staffQualifications).values({
        id: generateId(),
        staffId,
        qualificationId: qualId,
      });
    }

    await db.insert(logEntries).values({
      id: generateId(),
      action: "CREATE",
      details: `Created staff record for ${name}`,
      userId: user.id,
      userFullName: user.name,
      userRank: "",
      userRole: (user.role ?? "STAFF") as "STAFF" | "ADMIN",
    });

    return NextResponse.json(newStaff, { status: 201 });
  } catch (error) {
    const token = getTokenFromRequest(request);
    const user = token ? verifyToken(token) : null;
    if ((error as { code?: string })?.code === "23505") {
      return NextResponse.json(
        { error: "That phone number is already used by another staff member." },
        { status: 409 }
      );
    }
    if ((error as { code?: string })?.code === "23514") {
      return NextResponse.json(
        { error: "Assign a staff member to an LGA or a commission, not both." },
        { status: 422 }
      );
    }
    await logError({
      source: "api/staff",
      message: error instanceof Error ? error.message : "Unknown error",
      stack: error instanceof Error ? error.stack : undefined,
      request,
      userId: user?.id,
      userRole: user?.role,
    });
    return NextResponse.json(
      { error: "Something went wrong while saving. Please try again." },
      { status: 500 }
    );
  }
}

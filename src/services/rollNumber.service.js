// Student addresses are the roll number, such as 21bce001@nith.ac.in. Staff use names.
const STUDENT_EMAIL = /^(\d{2}[a-z]{3}\d{3})@nith\.ac\.in$/i;

/**
 * The roll number inside a college email, or null for any other address.
 * @param {string | null | undefined} email
 */
export function rollNumberFromEmail(email) {
  return STUDENT_EMAIL.exec(String(email ?? "").trim())?.[1].toUpperCase() ?? null;
}

/**
 * Saves the roll number of a signed-in student. The college gave them the address
 * and they proved they own it, so the number counts as verified.
 * @param {any} tx
 * @param {{ id: string, email: string, emailVerified: boolean }} user
 */
export async function saveRollNumber(tx, user) {
  const rollNumber = user.emailVerified ? rollNumberFromEmail(user.email) : null;
  if (!rollNumber) return;

  const current = await tx.studentProfile.findUnique({
    where: { userId: user.id },
    select: { verificationStatus: true },
  });
  if (current?.verificationStatus === "VERIFIED") return;

  const holder = await tx.studentProfile.findUnique({
    where: { rollNumber },
    select: { userId: true, verificationStatus: true },
  });
  if (holder && holder.userId !== user.id) {
    if (holder.verificationStatus === "VERIFIED") return;
    // Someone typed in a number that is not theirs. Its owner gets it back.
    await tx.studentProfile.update({
      where: { userId: holder.userId },
      data: { rollNumber: null },
    });
  }

  const data = { rollNumber, verificationStatus: "VERIFIED" };
  if (current) {
    await tx.studentProfile.update({ where: { userId: user.id }, data });
  } else {
    // Two sign-ins at the same moment must not fail each other.
    await tx.studentProfile.createMany({
      data: [{ userId: user.id, ...data }],
      skipDuplicates: true,
    });
  }
}

// Letters 4 and 5 of a roll number, as in the college's own list of student emails.
const BRANCHES = {
  AR: "Architecture",
  CE: "Civil Engineering",
  CH: "Chemical Engineering",
  CS: "Computer Science and Engineering",
  EC: "Electronics and Communication Engineering",
  EE: "Electrical Engineering",
  MA: "Mathematics and Computing",
  ME: "Mechanical Engineering",
  MS: "Materials Science and Engineering",
  PH: "Engineering Physics",
};
const FIRST_MONTH = 6; // July, when a new academic year starts.

/**
 * Fills an empty department and year from the roll number: in 25BCS024, 25 is the
 * year of enrollment, B is bachelor's (D is dual degree) and CS is the branch.
 * The year is worked out on every read, so it moves up on its own. Values that were
 * entered by hand win. The year stays empty once the programme is over.
 *
 * @template {{ rollNumber?: string | null, department?: string | null, yearOfStudy?: number | null }} T
 * @param {T | null | undefined} profile
 * @param {Date} [now]
 */
export function withStudyDetails(profile, now = new Date()) {
  const parts = /^(\d{2})([BD])([A-Z]{2})\d{3}$/.exec(profile?.rollNumber?.toUpperCase() ?? "");
  const branch = parts ? BRANCHES[parts[3]] : undefined;
  if (!branch) return profile ?? null;

  const session = now.getUTCFullYear() - (now.getUTCMonth() < FIRST_MONTH ? 1 : 0);
  const year = session - (2000 + Number(parts[1])) + 1;
  const length = parts[2] === "D" || parts[3] === "AR" ? 5 : 4;
  return {
    ...profile,
    department: profile.department ?? branch,
    yearOfStudy: profile.yearOfStudy ?? (year >= 1 && year <= length ? year : null),
  };
}

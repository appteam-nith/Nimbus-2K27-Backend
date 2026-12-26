import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { rollNumberFromEmail, saveRollNumber, withStudyDetails } from "../src/services/rollNumber.service.js";

function makeTx(profiles = []) {
  const find = (where) => profiles.find((p) => Object.entries(where).every(([k, v]) => p[k] === v));
  return {
    profiles,
    studentProfile: {
      findUnique: async ({ where }) => find(where) ?? null,
      update: async ({ where, data }) => Object.assign(find(where), data),
      createMany: async ({ data }) => profiles.push(...data),
    },
  };
}
const user = { id: "me", email: "21bce001@nith.ac.in", emailVerified: true };

describe("roll number from the college email", () => {
  it("reads student addresses only", () => {
    assert.equal(rollNumberFromEmail("21bce001@nith.ac.in"), "21BCE001");
    assert.equal(rollNumberFromEmail(" 23BCS045@NITH.AC.IN "), "23BCS045");
    for (const email of [
      "asha@nith.ac.in",
      "21bce001@gmail.com",
      "21bce001@nith.ac.in.evil.com",
      "x21bce001@nith.ac.in",
      "21bce0011@nith.ac.in",
      null,
    ]) {
      assert.equal(rollNumberFromEmail(email), null, String(email));
    }
  });

  it("saves it as verified, for a new and an existing profile", async () => {
    const fresh = makeTx();
    await saveRollNumber(fresh, user);
    assert.deepEqual(fresh.profiles, [
      { userId: "me", rollNumber: "21BCE001", verificationStatus: "VERIFIED" },
    ]);

    const typed = makeTx([
      { userId: "me", rollNumber: "WRONG", department: "Civil", verificationStatus: "UNVERIFIED" },
    ]);
    await saveRollNumber(typed, user);
    assert.equal(typed.profiles[0].rollNumber, "21BCE001");
    assert.equal(typed.profiles[0].department, "Civil");
  });

  it("gives the number back to its owner, but never touches a verified one", async () => {
    const taken = makeTx([{ userId: "other", rollNumber: "21BCE001", verificationStatus: "UNVERIFIED" }]);
    await saveRollNumber(taken, user);
    assert.equal(taken.profiles[0].rollNumber, null);
    assert.equal(taken.profiles[1].rollNumber, "21BCE001");

    const locked = makeTx([{ userId: "other", rollNumber: "21BCE001", verificationStatus: "VERIFIED" }]);
    await saveRollNumber(locked, user);
    assert.equal(locked.profiles.length, 1);

    const corrected = makeTx([{ userId: "me", rollNumber: "21BCE999", verificationStatus: "VERIFIED" }]);
    await saveRollNumber(corrected, user);
    assert.equal(corrected.profiles[0].rollNumber, "21BCE999");
  });

  it("ignores an email nobody has verified", async () => {
    const tx = makeTx();
    await saveRollNumber(tx, { ...user, emailVerified: false });
    assert.equal(tx.profiles.length, 0);
  });
});

describe("department and year from the roll number", () => {
  const read = (rollNumber, day, more = {}) => {
    const p = withStudyDetails({ rollNumber, department: null, yearOfStudy: null, ...more }, new Date(day));
    return [p.department, p.yearOfStudy];
  };
  const CS = "Computer Science and Engineering";

  it("moves the year up every July", () => {
    assert.deepEqual(read("25BCS024", "2025-08-01"), [CS, 1]);
    assert.deepEqual(read("25BCS024", "2026-06-30"), [CS, 1]);
    assert.deepEqual(read("25BCS024", "2026-07-01"), [CS, 2]);
    assert.deepEqual(read("25BCS024", "2026-12-25"), [CS, 2]);
  });

  it("stops after four years, or five for dual degree and architecture", () => {
    assert.equal(read("22BCS001", "2026-12-25")[1], null);
    assert.equal(read("22DCS001", "2026-12-25")[1], 5);
    assert.deepEqual(read("22BAR001", "2026-12-25"), ["Architecture", 5]);
    assert.equal(read("27BCS001", "2026-12-25")[1], null);
  });

  it("keeps what was entered by hand and leaves other numbers alone", () => {
    assert.deepEqual(read("25BCS024", "2026-12-25", { department: "CSE", yearOfStudy: 1 }), ["CSE", 1]);
    for (const roll of [null, "25MCS001", "25BXX001", "TEST-1"]) {
      assert.deepEqual(read(roll, "2026-12-25"), [null, null]);
    }
    assert.equal(withStudyDetails(null), null);
  });
});

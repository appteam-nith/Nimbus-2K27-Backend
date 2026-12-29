import { describe, it } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";

import { createClubLogosService } from "../src/services/clubLogos.service.js";
import { validateLogoBody } from "../src/validators/clubLogo.validator.js";

const CLUB = "66666666-6666-4666-8666-666666666666";
const OTHER = "77777777-7777-4777-8777-777777777777";
const LEAD = { id: "22222222-2222-4222-8222-222222222222", role: "ORGANIZER" };
const ADMIN = { id: "33333333-3333-4333-8333-333333333333", role: "ADMIN" };

function png(width = 160, height = 160) {
  const file = Buffer.alloc(64);
  Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(file);
  file.writeUInt32BE(width, 16);
  file.writeUInt32BE(height, 20);
  return file;
}

function setup() {
  const clubs = new Map([CLUB, OTHER].map((id) => [id, { id, name: id[0], logoUrl: null }]));
  const logos = new Map();
  const reads = { count: 0 };
  const db = {
    club: {
      findFirst: async ({ where }) => clubs.get(where.id) ?? null,
      update: async ({ where, data }) => Object.assign(clubs.get(where.id), data),
    },
    clubMembership: {
      findFirst: async ({ where }) =>
        where.clubId === CLUB && where.userId === LEAD.id && where.memberRole === "LEAD"
          ? { id: "m" }
          : null,
    },
    clubLogo: {
      upsert: async ({ where, create }) => logos.set(where.clubId, create),
      deleteMany: async ({ where }) => logos.delete(where.clubId),
      findFirst: async ({ where }) => {
        reads.count++;
        return logos.get(where.clubId) ?? null;
      },
    },
    $transaction: (steps) => Promise.all(steps),
  };
  let time = 1000;
  const service = createClubLogosService({ getDb: async () => db, now: () => new Date(time++) });
  return { db, service, clubs, reads };
}

describe("club pictures", () => {
  it("only accept a small PNG file", () => {
    assert.equal(validateLogoBody(png()).length, 64);
    for (const body of [undefined, {}, Buffer.alloc(0), Buffer.from("<svg/>".repeat(20))]) {
      assert.throws(() => validateLogoBody(body), { statusCode: 400 });
    }
    assert.throws(() => validateLogoBody(png(20_000, 20_000)), { statusCode: 400 });
    assert.throws(() => validateLogoBody(png(0, 10)), { statusCode: 400 });
  });

  it("are changed by an admin and by the organizer of the club only", async () => {
    const { service, clubs } = setup();
    await service.setLogo(CLUB, png(), LEAD);
    await service.setLogo(OTHER, png(), ADMIN);
    assert.match(clubs.get(CLUB).logoUrl, /^\/leaderboards\/clubs\/.*\/logo\?v=\d+$/);
    await assert.rejects(service.setLogo(OTHER, png(), LEAD), { statusCode: 403 });
    await assert.rejects(service.removeLogo(OTHER, LEAD), { statusCode: 403 });
    await assert.rejects(service.setLogo("no", png(), ADMIN), { statusCode: 404 });
  });

  it("come from memory until they change, with a new address each time", async () => {
    const { db, service, clubs, reads } = setup();
    await service.setLogo(CLUB, png(10, 10), LEAD);
    const before = clubs.get(CLUB).logoUrl;
    // As after a restart.
    const restarted = createClubLogosService({ getDb: async () => db });
    await restarted.getLogo(CLUB);
    await restarted.getLogo(CLUB);
    assert.equal((await service.getLogo(CLUB)).readUInt32BE(16), 10);
    assert.equal(reads.count, 1);
    await service.setLogo(CLUB, png(20, 20), LEAD);
    assert.notEqual(clubs.get(CLUB).logoUrl, before);
    assert.equal((await service.getLogo(CLUB)).readUInt32BE(16), 20);
    await service.removeLogo(CLUB, LEAD);
    assert.equal(clubs.get(CLUB).logoUrl, null);
    await assert.rejects(service.getLogo(CLUB), { statusCode: 404 });
  });

  it("need an account to change", async () => {
    const { default: routes } = await import("../src/routes/leaderboard.routes.js");
    const answer = await request(express().use(routes))
      .put(`/clubs/${CLUB}/logo`)
      .set("Content-Type", "image/png")
      .send(png());
    assert.equal(answer.status, 401);
  });
});

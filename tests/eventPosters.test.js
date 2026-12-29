import { describe, it } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";
import sharp from "sharp";

import errorHandler from "../src/middleware/error.middleware.js";
import { createEventPostersService } from "../src/services/eventPosters.service.js";
import { makePoster } from "../src/utils/posterImage.js";
import { validatePosterBody, validatePosterSize } from "../src/validators/poster.validator.js";

const EVENT = "66666666-6666-4666-8666-666666666666";
const CANCELLED = "77777777-7777-4777-8777-777777777777";
const OWNER = { id: "22222222-2222-4222-8222-222222222222", role: "ORGANIZER" };
const HELPER = { id: "44444444-4444-4444-8444-444444444444", role: "ORGANIZER" };
const OTHER = { id: "55555555-5555-4555-8555-555555555555", role: "ORGANIZER" };
const ADMIN = { id: "33333333-3333-4333-8333-333333333333", role: "ADMIN" };

const picture = (width, height, format = "jpeg") =>
  sharp({ create: { width, height, channels: 3, background: "#ff6a2b" } })
    .toFormat(format)
    .toBuffer();

const sizeOf = async (file) => {
  const { width, height, format } = await sharp(file).metadata();
  return [width, height, format];
};

function setup() {
  const events = new Map(
    [EVENT, CANCELLED].map((id) => [
      id,
      {
        id,
        status: id === EVENT ? "PUBLISHED" : "CANCELLED",
        createdById: OWNER.id,
        posterUrl: null,
      },
    ])
  );
  const posters = new Map();
  const reads = { count: 0 };
  const db = {
    event: {
      findUnique: async ({ where, select }) => {
        const event = events.get(where.id);
        const user = select.organizers.where.userId;
        return event
          ? { ...event, organizers: user === HELPER.id ? [{ userId: user }] : [] }
          : null;
      },
      update: async ({ where, data }) => Object.assign(events.get(where.id), data),
    },
    eventPoster: {
      upsert: async ({ where, create }) => posters.set(where.eventId, create),
      deleteMany: async ({ where }) => posters.delete(where.eventId),
      findUnique: async ({ where }) => {
        reads.count++;
        return posters.get(where.eventId) ?? null;
      },
    },
    $transaction: (steps) => Promise.all(steps),
  };
  let time = 1000;
  const service = createEventPostersService({
    getDb: async () => db,
    now: () => new Date(time++),
    makePoster: async (file) => ({ large: file, small: file.subarray(0, 1) }),
  });
  return { service, events, reads };
}

describe("event posters", () => {
  it("only accept a JPG or PNG file", async () => {
    for (const format of ["jpeg", "png"]) {
      const file = await picture(10, 10, format);
      assert.equal(validatePosterBody(file), file);
    }
    for (const body of [undefined, {}, Buffer.alloc(0), Buffer.from("<svg/>"), Buffer.from("GIF89a")]) {
      assert.throws(() => validatePosterBody(body), { statusCode: 400 });
    }
    assert.equal(validatePosterSize(undefined), "large");
    assert.equal(validatePosterSize("small"), "small");
    assert.throws(() => validatePosterSize("huge"), { statusCode: 400 });
  });

  it("become a large and a small WebP file of the same shape", async () => {
    const { large, small } = await makePoster(await picture(2160, 2700));
    assert.deepEqual(await sizeOf(large), [1080, 1350, "webp"]);
    assert.deepEqual(await sizeOf(small), [320, 400, "webp"]);
    // A small picture stays as it is.
    const square = await makePoster(await picture(200, 200, "png"));
    assert.deepEqual(await sizeOf(square.large), [200, 200, "webp"]);
  });

  it("are turned upright and lose the data of the camera", async () => {
    const photo = await sharp(await picture(300, 200))
      .withExif({ IFD0: { Copyright: "somebody" } })
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const { large } = await makePoster(photo);
    const meta = await sharp(large).metadata();
    assert.deepEqual([meta.width, meta.height, meta.exif], [200, 300, undefined]);
  });

  it("refuse a damaged or a gigantic picture", async () => {
    const damaged = Buffer.concat([Buffer.from("ffd8ff", "hex"), Buffer.alloc(50)]);
    await assert.rejects(makePoster(damaged), { statusCode: 400 });
    await assert.rejects(makePoster(await picture(8000, 6000, "png")), { statusCode: 400 });
  });

  it("are changed only by people who manage the event", async () => {
    const { service, events } = setup();
    for (const actor of [OWNER, HELPER, ADMIN]) {
      await service.setPoster(EVENT, Buffer.from("ab"), actor);
    }
    assert.match(events.get(EVENT).posterUrl, /^\/events\/.*\/poster\?v=\d+$/);
    await assert.rejects(service.setPoster(EVENT, Buffer.from("ab"), OTHER), { statusCode: 403 });
    await assert.rejects(service.removePoster(EVENT, OTHER), { statusCode: 403 });
    await assert.rejects(service.setPoster(CANCELLED, Buffer.from("ab"), OWNER), {
      statusCode: 409,
    });
    await assert.rejects(service.setPoster("none", Buffer.from("ab"), ADMIN), { statusCode: 404 });
  });

  it("come from memory until they change, with a new address each time", async () => {
    const { service, events, reads } = setup();
    await service.setPoster(EVENT, Buffer.from("ab"), OWNER);
    const before = events.get(EVENT).posterUrl;
    await service.getPoster(EVENT, "large");
    assert.equal(String(await service.getPoster(EVENT, "large")), "ab");
    assert.equal(reads.count, 1);
    assert.equal(String(await service.getPoster(EVENT, "small")), "a");
    await service.setPoster(EVENT, Buffer.from("cd"), OWNER);
    assert.notEqual(events.get(EVENT).posterUrl, before);
    assert.equal(String(await service.getPoster(EVENT, "large")), "cd");
    await service.removePoster(EVENT, OWNER);
    assert.equal(events.get(EVENT).posterUrl, null);
    await assert.rejects(service.getPoster(EVENT, "large"), { statusCode: 404 });
  });

  it("say how large a file may be", async () => {
    const app = express().use(express.raw({ type: "image/png", limit: 5 * 1024 * 1024 }), errorHandler);
    const answer = await request(app)
      .put("/")
      .set("Content-Type", "image/png")
      .send(Buffer.alloc(6_000_000));
    assert.equal(answer.status, 413);
    assert.match(answer.body.message, /limit is 5120 KB/);
  });

  it("need an account to change", async () => {
    const { default: routes } = await import("../src/routes/events.routes.js");
    const app = express().use(routes);
    const file = await picture(10, 10);
    const put = await request(app).put(`/${EVENT}/poster`).set("Content-Type", "image/jpeg").send(file);
    assert.equal(put.status, 401);
    assert.equal((await request(app).delete(`/${EVENT}/poster`)).status, 401);
  });
});

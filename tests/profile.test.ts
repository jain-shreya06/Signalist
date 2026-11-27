import assert from "node:assert/strict";
import test from "node:test";
import { mapAuthProfile } from "../server/src/profile.ts";

test("session profile mapping exposes Better Auth user creation date", () => {
  const createdAt = new Date("2024-03-14T12:30:00.000Z");
  const profile = mapAuthProfile({
    id: "user-123",
    name: "Ada Lovelace",
    email: "ada@example.com",
    emailVerified: true,
    image: null,
    createdAt,
  });
  assert.equal(profile.createdAt, createdAt);
  assert.equal(profile.id, "user-123");
  assert.deepEqual(Object.keys(profile).sort(), ["createdAt", "email", "emailVerified", "id", "image", "name"]);
});

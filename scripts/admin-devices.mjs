import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(24).toString("base64url");
const tokenPattern = /^[A-Za-z0-9_-]{32}$/;

export function adminDeviceStore(state, clock = Date.now) {
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const path = join(state, "admin-devices.sqlite");
  const db = new DatabaseSync(path);
  chmodSync(path, 0o600);
  db.exec("PRAGMA busy_timeout = 3500");
  db.exec("CREATE TABLE IF NOT EXISTS grant_codes (digest TEXT PRIMARY KEY, label TEXT NOT NULL, expires INTEGER NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, label TEXT NOT NULL, created INTEGER NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const removeExpired = db.prepare("DELETE FROM grant_codes WHERE expires <= ?");
  const createGrant = db.prepare("INSERT INTO grant_codes VALUES (?, ?, ?)");
  const consumeGrant = db.prepare("DELETE FROM grant_codes WHERE digest = ? AND expires > ? RETURNING label");
  const addDevice = db.prepare("INSERT INTO devices VALUES (?, ?, ?, ?)");
  const getDevice = db.prepare("SELECT id, label, created FROM devices WHERE digest = ?");
  const deviceExists = db.prepare("SELECT 1 FROM devices WHERE id = ?");
  const list = db.prepare("SELECT id, label, created FROM devices ORDER BY created DESC");
  const revoke = db.prepare("DELETE FROM devices WHERE id = ?");
  const readSettings = db.prepare("SELECT value FROM settings WHERE key = 'admin'");
  const saveSettings = db.prepare("INSERT OR REPLACE INTO settings VALUES ('admin', ?)");

  return {
    createGrant(label) {
      const name = typeof label === "string" ? label.trim() : "";
      if (!name || name.length > 100 || /[\x00-\x1f\x7f]/.test(name)) throw Error("Provide a device label (up to 100 characters).");
      const code = token();
      const now = clock();
      const expiresAt = now + 5 * 60 * 1000;
      removeExpired.run(now);
      createGrant.run(digest(code), name, expiresAt);
      return { code, expiresAt };
    },
    claim(code) {
      if (typeof code !== "string" || !tokenPattern.test(code)) return null;
      db.exec("BEGIN IMMEDIATE");
      try {
        const now = clock();
        const grant = consumeGrant.get(digest(code), now);
        if (!grant) {
          db.exec("ROLLBACK");
          return null;
        }
        const id = randomUUID();
        const credential = token();
        addDevice.run(id, digest(credential), grant.label, now);
        db.exec("COMMIT");
        return { id, label: grant.label, token: credential };
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    authenticate(value) {
      return typeof value === "string" && tokenPattern.test(value) ? getDevice.get(digest(value)) ?? null : null;
    },
    list: () => list.all(),
    has: (id) => Boolean(deviceExists.get(id)),
    settings() {
      const defaults = { terminalIdleMinutes: 20, scheduledPromptsEnabled: true };
      const stored = readSettings.get();
      if (!stored) return defaults;
      try {
        const parsed = JSON.parse(stored.value);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return defaults;
        return {
          terminalIdleMinutes: Number.isFinite(parsed.terminalIdleMinutes) && parsed.terminalIdleMinutes > 0
            ? parsed.terminalIdleMinutes : defaults.terminalIdleMinutes,
          scheduledPromptsEnabled: typeof parsed.scheduledPromptsEnabled === "boolean"
            ? parsed.scheduledPromptsEnabled : defaults.scheduledPromptsEnabled,
        };
      } catch {
        return defaults;
      }
    },
    updateSettings(value) {
      const { terminalIdleMinutes, scheduledPromptsEnabled } = value ?? {};
      if (!Number.isFinite(terminalIdleMinutes) || terminalIdleMinutes <= 0 ||
          typeof scheduledPromptsEnabled !== "boolean") {
        throw Error("Invalid Mac bridge settings.");
      }
      const settings = { terminalIdleMinutes, scheduledPromptsEnabled };
      saveSettings.run(JSON.stringify(settings));
      return settings;
    },
    revoke: (id) => revoke.run(id).changes > 0,
    close: () => db.close(),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, ...rest] = process.argv.slice(2);
  const state = process.env.MOBILECODEX_STATE || join(homedir(), ".mobilecodex");
  const devices = adminDeviceStore(state);
  try {
    if (action === "authorize") {
      const { code, expiresAt } = devices.createGrant(rest.join(" "));
      console.log(code);
      console.log("Valid once until " + new Date(expiresAt).toLocaleTimeString());
    } else if (action === "list") {
      for (const { id, label, created } of devices.list()) console.log([id, label, new Date(created).toISOString()].join("\t"));
    } else if (action === "revoke" && rest.length === 1) {
      if (!devices.revoke(rest[0])) throw Error("Administrator device not found.");
      console.log("Administrator authorization revoked.");
    } else {
      throw Error("Usage: node scripts/admin-devices.mjs authorize <device name> | list | revoke <device ID>");
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    devices.close();
  }
}

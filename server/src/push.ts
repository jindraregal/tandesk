// Web Push to the installed PWA: approvals and human handoffs ping your phone.
import webpush from "web-push";
import type { Config } from "./config.ts";
import { UserError } from "./core.ts";
import type { Db } from "./db.ts";

/** handoff: the notification gets Continue and Cancel buttons that finish or dismiss it. */
export type PushMessage = { title: string; body: string; url: string; tag?: string; handoff?: string };

export function createPush(config: Config, db: Db) {
  if (!config.secrets.vapidPublicKey || !config.secrets.vapidPrivateKey) {
    const keys = webpush.generateVAPIDKeys();
    config.secrets.vapidPublicKey = keys.publicKey;
    config.secrets.vapidPrivateKey = keys.privateKey;
    config.saveSecrets();
  }
  webpush.setVapidDetails(config.contact, config.secrets.vapidPublicKey, config.secrets.vapidPrivateKey);

  return {
    publicKey: config.secrets.vapidPublicKey,

    subscribe(sub: { endpoint: string }) {
      // The server POSTs to this URL, so it must be a push service on the internet, never a plain-http
      // address such as the Docker socket proxy next to it.
      if (!URL.canParse(String(sub?.endpoint)) || new URL(sub.endpoint).protocol !== "https:") throw new UserError("Push endpoint must be an https URL.");
      db.run("INSERT OR REPLACE INTO push_subs (endpoint, sub, created_at) VALUES (?, ?, ?)", sub.endpoint, JSON.stringify(sub), Date.now());
    },

    unsubscribe(endpoint: string) {
      db.run("DELETE FROM push_subs WHERE endpoint = ?", endpoint);
    },

    count: () => db.get<{ n: number }>("SELECT count(*) AS n FROM push_subs")?.n ?? 0,

    async send(msg: PushMessage) {
      const subs = db.all<{ endpoint: string; sub: string }>("SELECT endpoint, sub FROM push_subs");
      await Promise.all(
        subs.map(async ({ endpoint, sub }) => {
          try {
            await webpush.sendNotification(JSON.parse(sub), JSON.stringify(msg), { TTL: 3600, urgency: "high" });
          } catch (err: any) {
            // Gone or invalid: the browser dropped this subscription.
            if (err?.statusCode === 404 || err?.statusCode === 410) db.run("DELETE FROM push_subs WHERE endpoint = ?", endpoint);
            else console.warn(`[push] ${err?.statusCode ?? ""} ${err?.message ?? err}`);
          }
        }),
      );
    },
  };
}

export type Push = ReturnType<typeof createPush>;

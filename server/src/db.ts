import { Client } from "pg";

export type Who = { role: "server" } | { role: "visitor" } | { role: "member"; id: string };

/** Runs work in one transaction, as the server, a visitor, or one logged-in person. */
export async function withDb<T>(url: string, who: Who, work: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: url });
  await db.connect();
  try {
    await db.query("begin");
    await db.query("select set_config('app.profile_id', $1, true)", [who.role === "member" ? who.id : ""]);
    if (who.role !== "server") await db.query(`set local role ${who.role}`);
    const result = await work(db);
    await db.query("commit");
    return result;
  } catch (error) {
    await db.query("rollback").catch(() => {});
    throw error;
  } finally {
    await db.end().catch(() => {});
  }
}

// health-check (The Veil) — daily pipeline probe.
// Two checks: (1) Claude API reachable (early warning for depleted Anthropic
// credits, BEFORE Sunday's Ingest/Read fails), (2) weekly articles are fresh.
// On any failure it emails acprice@mac.com once. Gated by x-cron-key / ?key
// (VEIL_CRON_KEY). Scheduled daily by the pg_cron job `veil-healthcheck`.

const SECRET = Deno.env.get("VEIL_CRON_KEY") ?? "";
const SB = Deno.env.get("SUPABASE_URL")!;
const SRK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANTHROPIC = Deno.env.get("VEIL_ANTHROPIC_KEY") ?? "";
const BREVO = Deno.env.get("BREVO_API_KEY") ?? "";
const ALERT_TO = "acprice@mac.com";
const FRESH_DAYS = 8; // weekly cadence (Sunday Ingest/Read) + 1 day grace

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const key = req.headers.get("x-cron-key") ?? url.searchParams.get("key") ?? "";
  if (!SECRET || key !== SECRET) return new Response("no", { status: 401 });
  const json = (o: unknown) => new Response(JSON.stringify(o), { headers: { "content-type": "application/json" } });

  const problems: string[] = [];

  // 1) Claude reachable — the early-warning signal for credit depletion.
  let llmOk = false, llmDetail = "";
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": ANTHROPIC, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 4, messages: [{ role: "user", content: "ping" }] }),
    });
    llmOk = r.ok;
    if (!r.ok) {
      llmDetail = `HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`;
      problems.push(`Claude API is failing — ${llmDetail}`);
    }
  } catch (e) {
    llmDetail = String(e);
    problems.push(`Claude API unreachable — ${llmDetail}`);
  }

  // 2) Weekly content freshness (Sunday Ingest -> Read populates `articles`).
  let freshDetail = "";
  try {
    const r = await fetch(`${SB}/rest/v1/articles?select=created_at&order=created_at.desc&limit=1`, {
      headers: { apikey: SRK, Authorization: `Bearer ${SRK}` },
    });
    const rows = await r.json();
    const last = rows?.[0]?.created_at;
    if (!last) {
      problems.push("No scored articles found at all.");
    } else {
      const ageDays = (Date.now() - new Date(last).getTime()) / 86400000;
      freshDetail = `newest article is ${ageDays.toFixed(1)}d old (${String(last).slice(0, 10)})`;
      if (ageDays > FRESH_DAYS) {
        problems.push(`The Veil's weekly issue is stale — ${freshDetail}. Sunday's run likely failed (re-run the Make scenarios "The Veil Ingest", then "The Veil Read").`);
      }
    }
  } catch (e) {
    problems.push(`Content freshness check failed — ${String(e)}`);
  }

  if (problems.length === 0) return json({ ok: true, llmOk, freshDetail });

  // One alert email on failure.
  try {
    await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": BREVO, "content-type": "application/json" },
      body: JSON.stringify({
        sender: { name: "The Veil Monitor", email: "brief@theveil.media" },
        to: [{ email: ALERT_TO }],
        subject: "⚠️ The Veil: pipeline health check failed",
        htmlContent: `<div style="font-family:-apple-system,Arial,sans-serif;font-size:15px;line-height:1.6;color:#14151b;">
          <p>The Veil daily health check found a problem:</p>
          <ul>${problems.map((p) => `<li>${p}</li>`).join("")}</ul>
          <p>Most common cause is <b>Anthropic API credits running out</b>. Check <a href="https://console.anthropic.com">console.anthropic.com</a> &rarr; Billing, then re-run the Sunday scenarios if the issue already missed its send.</p>
        </div>`,
        tags: ["veil-monitor"],
      }),
    });
  } catch { /* alert is best-effort */ }

  return json({ ok: false, alerted: true, problems, freshDetail });
});

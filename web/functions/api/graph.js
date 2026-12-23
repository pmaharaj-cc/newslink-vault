const UPSTREAM = "https://raw.githubusercontent.com/pmaharaj-cc/newslink-vault/main/data/entities.json";

const OK_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "public, max-age=900",
  "Access-Control-Allow-Origin": "*"
};

const ERR_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*"
};

function failure() {
  return new Response(JSON.stringify({ error: "Upstream graph request failed" }), {
    status: 502,
    headers: ERR_HEADERS
  });
}

export async function onRequestGet() {
  try {
    const upstream = await fetch(UPSTREAM, {
      cf: { cacheTtl: 900, cacheEverything: true }
    });
    if (!upstream.ok) return failure();
    let text = await upstream.text();
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    JSON.parse(text);
    return new Response(text, { status: 200, headers: OK_HEADERS });
  } catch (error) {
    return failure();
  }
}

import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

// Local endpoint that adds the API key, so it never reaches the browser
function generateApi(env) {
  const handler = async (req, res) => {
    const send = (status, body) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    if (req.method !== "POST") return send(405, { error: { message: "Use POST" } });
    // Refuse calls made by other websites open in the same browser
    if (!String(req.headers["content-type"]).startsWith("application/json")) {
      return send(415, { error: { message: "Send JSON" } });
    }
    if (!env.ANTHROPIC_API_KEY || !env.MODEL_ID) {
      return send(500, { error: { message: "Set ANTHROPIC_API_KEY and MODEL_ID in .env, then restart." } });
    }
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { messages, max_tokens } = JSON.parse(Buffer.concat(chunks).toString());
      const upstream = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": env.ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({ model: env.MODEL_ID, max_tokens, messages }),
      });
      send(upstream.status, await upstream.text());
    } catch (e) {
      send(502, { error: { message: e.message } });
    }
  };
  const mount = (server) => { server.middlewares.use("/api/generate", handler); };
  return { name: "generate-api", configureServer: mount, configurePreviewServer: mount };
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), generateApi(loadEnv(mode, process.cwd(), ""))],
}));

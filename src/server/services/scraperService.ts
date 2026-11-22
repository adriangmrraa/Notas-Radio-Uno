import axios from "axios";
import * as cheerio from "cheerio";
import { generateText } from "ai";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import type { AiUsageContext } from "../../shared/types.js";
import { withAiUsageRecording } from "./aiUsageService.js";
import {
  assertPublicHttpUrl,
  type DnsLookupFn,
} from "../lib/publicUrl.js";

interface ScrapedArticle {
  title: string;
  content: string;
  imageUrl: string | undefined;
  datePublished: string | undefined;
}

/** Deps inyectables para tests — nunca tocar red ni DNS real. */
export interface ScrapeDeps {
  lookup?: DnsLookupFn;
  /** Mínima forma de axios.get — el test la stubbea. */
  axiosGet?: (
    url: string,
    config?: Record<string, unknown>,
  ) => Promise<{ status: number; headers: Record<string, unknown>; data: string }>;
}

/** Techo del HTML descargado (axios lo aplica sobre el stream de respuesta). */
const MAX_HTML_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 5;

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "es-AR,es;q=0.9,en;q=0.8",
} as const;

const defaultAxiosGet: NonNullable<ScrapeDeps["axiosGet"]> = async (u, cfg) => {
  const r = await axios.get<string>(u, cfg);
  return {
    status: r.status,
    headers: r.headers as unknown as Record<string, unknown>,
    data: r.data as unknown as string,
  };
};

/**
 * Fetch del HTML con guardias anti-SSRF:
 *   - CADA URL (la inicial y cada redirect) pasa por `assertPublicHttpUrl`
 *     — un 301 a 169.254.169.254 o a un host que re-resuelve a RFC1918 se
 *     rechaza igual que la URL original.
 *   - `maxRedirects: 0` + `validateStatus < 400`: los 3xx se leen a mano y
 *     se re-validan; los 4xx+ vuelven a ser error como antes.
 *   - `maxContentLength`/`responseType` acotan el body en memoria.
 */
async function fetchArticleHtml(url: string, deps: ScrapeDeps): Promise<string> {
  const lookup = deps.lookup;
  const axiosGet = deps.axiosGet ?? defaultAxiosGet;

  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    await assertPublicHttpUrl(current, { lookup });
    const res = await axiosGet(current, {
      headers: BROWSER_HEADERS,
      timeout: 15000,
      maxRedirects: 0,
      validateStatus: (s: number) => s < 400,
      responseType: "text",
      maxContentLength: MAX_HTML_BYTES,
      maxBodyLength: MAX_HTML_BYTES,
    });

    const location = res.headers["location"];
    if (res.status >= 300 && res.status < 400 && typeof location === "string" && location) {
      current = new URL(location, current).toString();
      continue;
    }
    // validateStatus (<400) resolvió: acá sólo llegan 2xx.
    return res.data;
  }
  throw new Error("El artículo excedió el máximo de redirecciones");
}

/**
 * Scrapes a news article from ANY portal.
 * Step 1: Fetch HTML + extract with cheerio (og:image, basic text)
 * Step 2: Use AI to extract clean title + content from raw text (no ads, no nav, no junk)
 *
 * `usageCtx` (PI-03): si viene, la llamada a Gemini deja evento en
 * `ai_usage_events` — éxito con tokens o `success=false` si el provider
 * falla (el registro nunca rompe el scrape).
 */
async function scrapeElComercialArticle(
  url: string,
  usageCtx?: AiUsageContext,
  deps: ScrapeDeps = {},
): Promise<ScrapedArticle> {
  try {
    // Step 1: Fetch and parse HTML (cada hop re-validado contra SSRF)
    const html = await fetchArticleHtml(url, deps);
    const $ = cheerio.load(html);

    // Remove noise before extracting text
    $("script, style, nav, footer, header, aside, .ad, .ads, .advertisement, .sidebar, .menu, .nav, .comments, .related, .social-share, .share-buttons, iframe, noscript").remove();

    // Extract metadata (reliable across sites)
    const ogTitle = $('meta[property="og:title"]').attr("content")?.trim() || "";
    const ogDesc = $('meta[property="og:description"]').attr("content")?.trim() || "";
    const ogImage = $('meta[property="og:image"]').attr("content")?.trim() || "";
    const twitterImage = $('meta[name="twitter:image"]').attr("content")?.trim() || "";
    const h1 = $("h1").first().text().trim() || "";
    const datePublished =
      $('meta[property="article:published_time"]').attr("content") ||
      $('meta[itemprop="datePublished"]').attr("content") ||
      $("time[datetime]").first().attr("datetime") ||
      undefined;

    // Image: og:image is the most reliable across all portals
    const imageUrl = ogImage || twitterImage || $("article img").first().attr("src") || undefined;

    // Extract raw article text for AI processing
    const rawText = (
      $("article").text() ||
      $('[itemprop="articleBody"]').text() ||
      $(".article-body, .story-body, .entry-content, .post-content, .nota-cuerpo, .body-nota, .cuerpo-nota, main").text() ||
      $("body").text()
    ).replace(/\s+/g, " ").trim();

    // Step 2: Use AI to extract clean title + content
    const apiKey = process.env.GEMINI_API_KEY;
    if (apiKey && rawText.length > 100) {
      try {
        const google = createGoogleGenerativeAI({ apiKey });
        const aiResult = await withAiUsageRecording(
          { provider: 'google', model: 'gemini-2.0-flash', usageCtx },
          async () => {
            const r = await generateText({
              model: google("gemini-2.0-flash"),
              prompt: `Sos un extractor de noticias. De este texto crudo de una página web, extraé SOLAMENTE el contenido periodístico.

CONTEXTO:
- URL: ${url}
- Título detectado: ${ogTitle || h1}
- Descripción OG: ${ogDesc}

TEXTO CRUDO DE LA PÁGINA:
${rawText.slice(0, 8000)}

RESPONDÉ en formato JSON estricto (sin markdown, sin backticks):
{"title": "título limpio de la nota", "content": "contenido completo de la nota periodística, solo el cuerpo, sin anuncios ni navegación ni textos laterales. Máximo 3 párrafos."}`,
              maxOutputTokens: 1000,
            });
            return { value: r.text, usage: r.usage };
          },
        );

        // Parse AI response
        const cleaned = aiResult.replace(/```json\s*/g, "").replace(/```\s*/g, "").trim();
        const parsed = JSON.parse(cleaned) as { title: string; content: string };

        console.log(`[Scraper] AI extraction OK: "${parsed.title.slice(0, 50)}..." (${parsed.content.length} chars)`);

        return {
          title: parsed.title || ogTitle || h1,
          content: parsed.content || ogDesc,
          imageUrl,
          datePublished,
        };
      } catch (aiError) {
        console.error("[Scraper] AI extraction failed, falling back to meta tags:", aiError);
      }
    }

    // Fallback: use meta tags only (no AI)
    const title = ogTitle || h1 || $("title").text().trim();
    const content = ogDesc || rawText.slice(0, 500);

    if (!title) {
      throw new Error(`No se pudo extraer el título de: ${url}`);
    }

    console.log(`[Scraper] Fallback extraction: "${title.slice(0, 50)}..." (${content.length} chars)`);

    return { title, content, imageUrl, datePublished };
  } catch (error) {
    console.error("Error al raspar el artículo:", error);
    throw error;
  }
}

export { scrapeElComercialArticle };
export type { ScrapedArticle };

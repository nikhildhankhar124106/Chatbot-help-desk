import type { FastifyInstance } from "fastify";
import { createRequire } from "module";
import { qdrant } from "../lib/qdrant.js";
import { getEmbeddings } from "../llm/embedding.js";
import { extractTextFromPDF } from "../utils/ocr.js";
import { verifyCollegeContent } from "../lib/guardrails.js";
import crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);
const pdfParse = require("pdf-parse");

export async function uploadRoute(app: FastifyInstance) {
  /**
   * POST /extract-text
   * ─────────────────────────────────────────────────────────────────
   * Lightweight PDF text extraction endpoint — does NOT index into
   * Qdrant. Used in web-search mode to enrich search queries with
   * PDF content without storing anything permanently.
   *
   * Returns: { text: string }  (first 3000 chars of extracted text)
   */
  app.post("/extract-text", async (req, reply) => {
    try {
      const data = await req.file();
      if (!data) {
        return reply.status(400).send({ error: "No file uploaded" });
      }

      const buffer = await data.toBuffer();

      let text = "";
      let usedOcr = false;

      // ── Step 1: Try pdf-parse (fast, text-based PDFs) ──────────────
      try {
        const parsed = await pdfParse(buffer);
        text = (parsed.text || "").replace(/\s+/g, " ").trim();
      } catch (err) {
        console.warn(`[ExtractText] pdf-parse threw — will try OCR:`, err);
      }

      // ── Step 2: If empty (scanned PDF), fall back to OCR ───────────
      if (!text) {
        console.log(`[ExtractText] Empty text from pdf-parse — trying OCR fallback...`);
        try {
          const pages = await extractTextFromPDF(buffer, data.filename, () => {});
          text = pages.map(p => p.text).join(" ").replace(/\s+/g, " ").trim();
          usedOcr = true;
          console.log(`[ExtractText] OCR returned ${text.length} chars`);
        } catch (ocrErr) {
          console.error(`[ExtractText] OCR also failed:`, ocrErr);
        }
      }

      // Allow up to ~15,000 chars (approx 3-4k tokens) for Web Mode context
      const snippet = text.slice(0, 15000);

      return reply.send({
        text: snippet,
        filename: data.filename,
        scanned: usedOcr,
        empty: !snippet,
      });
    } catch (err) {
      console.error("[ExtractText] Error:", err);
      return reply.status(500).send({
        error: "ExtractText Error",
        message: err instanceof Error ? err.message : "Failed to extract text",
      });
    }
  });


  app.post("/upload", async (req, reply) => {
    try {
      const data = await req.file();

      if (!data) {
        return reply.status(400).send({ error: "No file uploaded" });
      }

      const buffer = await data.toBuffer();
      const filename = data.filename || "document";
      const ext = filename.split(".").pop()?.toLowerCase() ?? "";

      // Supported file types
      const supportedTypes = ["pdf", "txt", "text"];
      if (!supportedTypes.includes(ext)) {
        return reply.status(400).send({
          error: "Unsupported file type",
          message: `Only PDF and TXT files are supported. Got: .${ext}`,
        });
      }

      // Setup SSE first so we can report OCR progress
      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "Access-Control-Allow-Origin": "*",
      });
      reply.hijack();

      let pages: { page: number; text: string }[];

      if (ext === "txt" || ext === "text") {
        // Plain text: treat the whole file as one "page"
        reply.raw.write(`data: ${JSON.stringify({ status: "extracting", message: "Reading text file..." })}\n\n`);
        const text = buffer.toString("utf-8").replace(/\r\n/g, "\n").trim();
        if (!text) {
          reply.raw.write(`data: ${JSON.stringify({ status: "error", message: "The text file appears to be empty." })}\n\n`);
          reply.raw.end();
          return;
        }
        pages = [{ page: 1, text }];
      } else {
        // PDF: use OCR pipeline with progress reporting
        pages = await extractTextFromPDF(buffer, filename, (prog) => {
          reply.raw.write(`data: ${JSON.stringify(prog)}\n\n`);
        });
      }

      const totalChars = pages.reduce((acc, p) => acc + p.text.length, 0);
      const fullText = pages.map(p => p.text).join("\n");
      console.log(`[RAG Upload] Extracted ${totalChars} chars across ${pages.length} pages from: ${filename}`);

      if (totalChars < 50) {
        reply.raw.write(`data: ${JSON.stringify({ status: "error", message: "No readable text found. The file may be empty or unreadable." })}\n\n`);
        reply.raw.end();
        return;
      }

      // ── Guardrail Check ─────────────────────────────────────────────
      reply.raw.write(`data: ${JSON.stringify({ status: "verifying", message: "Verifying document relevance..." })}\n\n`);
      const { isAllowed, reason } = await verifyCollegeContent(fullText);

      if (!isAllowed) {
        console.warn(`[RAG Upload] REJECTED: ${filename}. Reason: ${reason}`);
        reply.raw.write(`data: ${JSON.stringify({ status: "error", message: reason ?? "Document is not related to colleges or academics." })}\n\n`);
        reply.raw.end();
        return;
      }
      console.log(`[RAG Upload] ALLOWED: ${filename}`);

      // ── Chunk text (sliding window per page) ────────────────────────
      const chunkSize = 3000;
      const overlap = 400;
      const chunks: { text: string; page: number }[] = [];

      for (const page of pages) {
        // Skip only truly empty pages (< 10 chars), not short ones
        if (page.text.length < 10) continue;
        // Add page-number prefix so chunks are always traceable
        const pagePrefix = `[Page ${page.page}] `;
        const pageText = pagePrefix + page.text;
        for (let i = 0; i < pageText.length; i += chunkSize - overlap) {
          const textChunk = pageText.slice(i, i + chunkSize).trim();
          if (textChunk.length > 20) {
            chunks.push({ text: textChunk, page: page.page });
          }
        }
      }

      if (chunks.length === 0) {
        reply.raw.write(`data: ${JSON.stringify({ status: "error", message: "No usable text chunks could be created from this document." })}\n\n`);
        reply.raw.end();
        return;
      }

      console.log(`[RAG Upload] ${chunks.length} chunks created. Beginning vectorization...`);
      reply.raw.write(`data: ${JSON.stringify({ status: "started", total: chunks.length })}\n\n`);

      // Remove any previous vectors for the same filename so re-uploads never create duplicates
      try {
        await qdrant.delete("college_docs", {
          wait: true,
          filter: { must: [{ key: "document", match: { value: filename } }] },
        });
      } catch (delErr) {
        console.warn(`[RAG Upload] Could not clear old vectors for "${filename}":`, (delErr as Error).message);
      }

      // ── Client-disconnect guard ─────────────────────────────────────
      let clientAborted = false;
      const onSocketClose = () => {
        clientAborted = true;
        console.warn(`[RAG Upload] Client disconnected — aborting at chunk ${totalIndexed + 1}/${chunks.length}.`);
      };
      reply.raw.socket?.on("close", onSocketClose);

      // ── Parallel batch embedding + indexing ─────────────────────────
      const BATCH_SIZE = 8;
      let totalIndexed = 0;

      for (let batchStart = 0; batchStart < chunks.length; batchStart += BATCH_SIZE) {
        if (clientAborted) break;

        const batch = chunks.slice(batchStart, Math.min(batchStart + BATCH_SIZE, chunks.length));
        const embeddings = await getEmbeddings(batch.map(c => c.text));

        const points = batch.map((chunkObj, j) => ({
          id: crypto.randomUUID(),
          vector: embeddings[j]!,
          payload: {
            text: chunkObj.text,
            document: filename,
            page_number: chunkObj.page,
            chunk_index: batchStart + j,
          },
        }));

        await qdrant.upsert("college_docs", { wait: true, points });
        totalIndexed += batch.length;
        reply.raw.write(`data: ${JSON.stringify({ status: "embedding", progress: totalIndexed, total: chunks.length })}\n\n`);
      }

      reply.raw.socket?.off("close", onSocketClose);

      if (clientAborted) {
        reply.raw.end();
        return;
      }

      // Save original file for preview
      const uploadPath = path.join(__dirname, "../../uploads", filename);
      await fs.writeFile(uploadPath, buffer);

      reply.raw.write(`data: ${JSON.stringify({
        status: "done",
        message: "Document processed and indexed",
        chunksCount: chunks.length,
        fileUrl: `/uploads/${encodeURIComponent(filename)}`,
      })}\n\n`);
      reply.raw.end();

    } catch (err) {
      console.error("[RAG Upload] Error:", err);
      if (!reply.raw.headersSent) {
        reply.status(500).send({
          error: "Upload Error",
          message: err instanceof Error ? err.message : "Failed to process document",
        });
      } else {
        reply.raw.write(`data: ${JSON.stringify({ status: "error", message: err instanceof Error ? err.message : "Failed to process document" })}\n\n`);
        reply.raw.end();
      }
    }
  });
}

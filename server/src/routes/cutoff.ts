import type { FastifyInstance } from "fastify";
import { generateChatCompletion, getFastModel } from "../llm/openai.js";
import { sql } from "../lib/db.js";
import { searchWeb } from "../lib/search.js";

/**
 * Mock Cutoff Data (Still used as context for the LLM to maintain consistency)
 */
const CUTOFF_CONTEXT = [
  {
    college: "IIT Madras",
    exam: "JEE Advanced",
    branches: [
      { name: "Computer Science and Engineering", open: 148, obc: 82, sc: 45, st: 22 },
      { name: "Electrical Engineering", open: 615, obc: 320, sc: 160, st: 85 }
    ]
  },
  {
    college: "NIT Trichy",
    exam: "JEE Main",
    branches: [
      { name: "Computer Science and Engineering", open: 714, obc: 350, sc: 180, st: 90 }
    ]
  }
];

export async function cutoffRoute(app: FastifyInstance) {
  app.post("/api/cutoff/predict", async (request, reply) => {
    const { rank, category, examType, field, gender, state, domicile, budget, boardPercentage } = request.body as { 
      rank: number; 
      category: string; 
      examType: string;
      field: string;
      gender: string;
      state: string;
      domicile: string;
      budget: number;
      boardPercentage?: number | null;
    };

    if (!rank || !category || !examType) {
      return reply.status(400).send({ error: "Missing required fields: rank, category, examType" });
    }

    try {
      // ── Step 1: Retrieval (RAG) ──────────────────────────────────────────
      const lowerBound = Math.round(rank * 0.8);
      const upperBound = Math.round(rank * 1.5); 

      let retrievedCutoffs: any[] = [];
      try {
        retrievedCutoffs = await sql`
          SELECT college, branch, exam_type, closing_rank, category
          FROM college_cutoffs
          WHERE exam_type = ${examType}
          AND closing_rank BETWEEN ${lowerBound} AND ${upperBound}
          LIMIT 40
        `;
      } catch (dbErr) {
        console.warn("[Predictor] DB query failed (continuing without DB data):", (dbErr as Error).message || dbErr);
      }

      // ── Step 1b: Web Search Fallback (Improve Recall) ─────────────────────
      let webContext = "";
      if (retrievedCutoffs.length < 5) {
        console.log(`[Retrieval] Sparse DB results (${retrievedCutoffs.length}). Initiating web search...`);
        const searchQuery = `${examType} 2024 cutoff for ${category} rank ${rank} ${field}`;
        const searchResults = await searchWeb(searchQuery);
        webContext = searchResults.map(r => `[Source: ${r.url}] ${r.content}`).join("\n");
      }

      const hasAnyData = retrievedCutoffs.length > 0 || webContext.length > 0;

      // ── Step 2: Call LLM with Context ────────────────────────────────
      const prompt = `
        You are an Admission Intelligence Engine.
        Predict the top 10 institutions the user can get into.

        USER PROFILE:
        - Exam: ${examType} (${field})
        - Rank: ${rank}, Category: ${category}, Gender: ${gender}
        - Domicile: ${domicile}, Quota: ${state}
        - Budget: ₹${budget.toLocaleString()}/yr
        - 12th%: ${boardPercentage || "N/A"}

        DB DATA:
        ${retrievedCutoffs.length > 0 ? JSON.stringify(retrievedCutoffs.slice(0, 15)) : "No DB matches."}

        WEB DATA:
        ${webContext ? webContext.slice(0, 1200) : "None. Use your knowledge of 2024 cutoffs."}

        ${!hasAnyData ? "No live data available — use 2024 historical cutoffs from your training." : ""}

        Return ONLY valid JSON (no markdown fences). Format:
        {"predictions":[{"college":"...","overall_probability":0-100,"status":"High|Moderate|Low","exam":"...","location":"...","fees":"...","placements":"...","eligibility":"...","courses":[{"name":"...","probability":0-100,"cutoff":number,"course_highlights":"..."}],"citations":[{"source":"...","url":"..."}]}]}
      `;

      const llmResponse = await generateChatCompletion([
        { role: "system", content: "You are a college admission advisor. Output ONLY valid JSON. Return a JSON object with a 'predictions' array. No markdown, no explanation." },
        { role: "user", content: prompt }
      ], getFastModel(), 3000, false);

      if (!llmResponse || llmResponse.trim().length === 0) {
        throw new Error("LLM returned an empty response. The model may be overloaded — please try again.");
      }

      // Parse LLM response (strip markdown fences if present)
      const cleanedResponse = llmResponse
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```\s*$/i, "")
        .trim();
      let predictions: any[] = [];
      try {
        const parsed = JSON.parse(cleanedResponse);
        predictions = parsed.predictions || (Array.isArray(parsed) ? parsed : []);
      } catch (e) {
        console.error("JSON Parse Error, attempting recovery...", e);
        const match = cleanedResponse.match(/\{\s*"predictions"[\s\S]*\}/) || cleanedResponse.match(/\[\s*\{[\s\S]*\}\s*\]/);
        if (match) {
          const recovered = JSON.parse(match[0]);
          predictions = recovered.predictions || recovered;
        } else {
          throw new Error("Could not extract valid JSON from LLM response");
        }
      }

      // ── Step 3: Self-Learning (Save Scraped Data) ──────────────────────────
      // Update college_achievements with scraped data in background
      (async () => {
        try {
          for (const pred of predictions) {
            // Only update if we have a college name and some scraped intel
            if (!pred.college) continue;
            
            // Extract numeric package if possible
            const pkgMatch = pred.placements?.match(/₹?(\d+(\.\d+)?)\s*(L|LPA)/i);
            const avgPkg = pkgMatch ? parseFloat(pkgMatch[1]) : 0;

            await sql`
              INSERT INTO college_achievements (college, city, fees_range, avg_package, last_updated)
              VALUES (${pred.college}, ${pred.location}, ${pred.fees}, ${avgPkg}, NOW())
              ON CONFLICT (college) DO UPDATE SET
                fees_range = COALESCE(college_achievements.fees_range, EXCLUDED.fees_range),
                city = COALESCE(college_achievements.city, EXCLUDED.city),
                avg_package = CASE WHEN college_achievements.avg_package = 0 THEN EXCLUDED.avg_package ELSE college_achievements.avg_package END,
                last_updated = NOW()
              WHERE college_achievements.fees_range IS NULL 
                 OR college_achievements.avg_package = 0
            `;
          }
          console.log(`[Self-Learning] Updated ${predictions.length} college profiles with scraped data.`);
        } catch (learnErr) {
          console.warn("[Self-Learning] Background update failed:", learnErr);
        }
      })();

      // ── Store in Database (non-fatal if transient DB timeout) ──────────────
      try {
        await sql`
          INSERT INTO predictions (rank, category, exam_type, gender, state, results)
          VALUES (${rank}, ${category}, ${examType}, ${gender}, ${state}, ${JSON.stringify(predictions)})
        `;
      } catch (dbErr) {
        console.warn("[Predictor] Failed to store prediction in DB (non-fatal):", (dbErr as Error).message || dbErr);
      }

      reply.send({ 
        predictions,
        metadata: {
          rank,
          category,
          examType,
          gender,
          state,
          engine: "AI-Neural-V8-SelfLearner"
        }
      });

    } catch (err) {
      console.error("LLM Prediction Error:", err);
      const message = err instanceof Error ? err.message : "Unknown error";
      return reply.status(500).send({ error: message.includes("abort") || message.includes("timeout")
        ? "Prediction timed out — the AI took too long. Please try again."
        : `Failed to generate AI prediction: ${message}`
      });
    }
  });
}

import { fetchWithTimeout } from "../utils/fetchUtils.js";

export type SearchResult = {
  title: string;
  url: string;
  content: string;
  score: number;
};

export async function searchWeb(query: string): Promise<SearchResult[]> {
  const apiKey = process.env.TAVILY_API_KEY;

  // Treat missing or placeholder keys as not configured
  if (!apiKey || apiKey.startsWith("your_") || apiKey === "your_tavily_api_key") {
    console.warn("TAVILY_API_KEY is missing or placeholder. Web search skipped.");
    return [];
  }

  try {
    const response = await fetchWithTimeout(
      "https://api.tavily.com/search",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          api_key: apiKey,
          query: query,
          search_depth: "advanced",
          include_answer: true,
          include_raw_content: true,
          max_results: 8,
        }),
      },
      10000
    );

    const data = await response.json();
    return data.results || [];
  } catch (error) {
    console.error("Tavily Search Error:", error);
    return [];
  }
}

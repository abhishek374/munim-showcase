import { GoogleGenAI, Modality } from "@google/genai";

/**
 * Image client — same transport rule as ../client.ts.
 *
 * This module threw at IMPORT time if the managed-proxy vars were absent, and
 * app.ts imports the package eagerly, so the whole server refused to boot
 * without them even when nothing generated an image. Kept in step with the text
 * client deliberately: two copies of this rule is how they drifted apart.
 */
const proxyBaseUrl = process.env.AI_INTEGRATIONS_GEMINI_BASE_URL;
const proxyKey = process.env.AI_INTEGRATIONS_GEMINI_API_KEY;
const directKey = process.env.GEMINI_API_KEY;
// Direct key wins when both exist — same rule and reasoning as ../client.ts.
const useProxy = Boolean(proxyBaseUrl && proxyKey && !directKey);

if (!useProxy && !directKey) {
  throw new Error(
    "No Gemini credentials. Set GEMINI_API_KEY to a Google AI Studio key to call " +
      "Google directly (or configure a managed proxy with " +
      "AI_INTEGRATIONS_GEMINI_BASE_URL + AI_INTEGRATIONS_GEMINI_API_KEY).",
  );
}

export const ai = useProxy
  ? new GoogleGenAI({
      apiKey: proxyKey,
      httpOptions: { apiVersion: "", baseUrl: proxyBaseUrl },
    })
  : new GoogleGenAI({ apiKey: directKey });

/** Overridable for the same reason as GEMINI_MODEL — model availability differs by account. */
const IMAGE_MODEL = process.env.GEMINI_IMAGE_MODEL ?? "gemini-2.5-flash-image";

export async function generateImage(
  prompt: string
): Promise<{ b64_json: string; mimeType: string }> {
  const response = await ai.models.generateContent({
    model: IMAGE_MODEL,
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    config: {
      responseModalities: [Modality.TEXT, Modality.IMAGE],
    },
  });

  const candidate = response.candidates?.[0];
  const imagePart = candidate?.content?.parts?.find(
    (part: { inlineData?: { data?: string; mimeType?: string } }) => part.inlineData
  );

  if (!imagePart?.inlineData?.data) {
    throw new Error("No image data in response");
  }

  return {
    b64_json: imagePart.inlineData.data,
    mimeType: imagePart.inlineData.mimeType || "image/png",
  };
}

import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { GoogleGenAI, Type } from "@google/genai";
import dotenv from "dotenv";

dotenv.config();

const app = express();
const PORT = 3000;

// Increase limit to handle base64 audio payloads nicely
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));

// Shared Gemini client initializer (lazy loaded)
let aiClient: GoogleGenAI | null = null;
function getGeminiClient(): GoogleGenAI {
  const key = process.env.GEMINI_API_KEY || process.env.Gemini_API_Key;
  if (!key || key === "MY_GEMINI_API_KEY" || key === "") {
    throw new Error("Gemini API key is not configured. Please add your key in Settings > Secrets using Gemini_API_Key or GEMINI_API_KEY.");
  }
  if (!aiClient) {
    aiClient = new GoogleGenAI({
      apiKey: key,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
  }
  return aiClient;
}

// Check configuration state
app.get("/api/config-status", (req, res) => {
  const configuredKey = process.env.GEMINI_API_KEY || process.env.Gemini_API_Key;
  const hasKey = !!configuredKey && configuredKey !== "MY_GEMINI_API_KEY" && configuredKey !== "";
  res.json({
    geminiApiKeyConfigured: hasKey,
    appUrl: process.env.APP_URL || "http://localhost:3000"
  });
});

// Endpoint to evaluate math audio using Gemini API
app.post("/api/evaluate-math-audio", async (req, res) => {
  try {
    const { operation, correctAnswer, audioBase64, mimeType, durationSeconds, clientTranscript } = req.body;

    if (!operation || !audioBase64) {
      return res.status(400).json({
        error: "Missing required parameters: operation and audioBase64 are required."
      });
    }

    // Helper function to turn Portuguese words ("dezesseis", "oitenta e cinco") to numbers
    const parsePortugueseNumber = (text: string): number | null => {
      if (!text) return null;
      const normalized = text.toLowerCase().trim().replace(/[.,\/#!$%\^&\*;:{}=\-_`~()]/g, "");
      
      const wordMap: { [key: string]: number } = {
        zero: 0, um: 1, dois: 2, tres: 3, três: 3, quatro: 4, cinco: 5,
        seis: 6, sete: 7, oito: 8, nove: 9, dez: 10, onze: 11, doze: 12,
        treze: 13, quatorze: 14, catorze: 14, quinze: 15, dezesseis: 16,
        dezessete: 17, dezoito: 18, dezenove: 19, vinte: 20, trinta: 30,
        quarenta: 40, cinquenta: 50, sessenta: 60, setenta: 70, oitenta: 80,
        noventa: 90, cem: 100, cento: 100
      };

      // Direct digit parsing
      const parsed = parseFloat(normalized);
      if (!isNaN(parsed)) return parsed;

      // Compound words parsing ("oitenta e cinco" -> 85, "vinte e um" -> 21)
      const parts = normalized.split(/\s+e\s+|\s+/);
      let total = 0;
      let matches = false;
      
      for (const part of parts) {
        if (wordMap[part] !== undefined) {
          total += wordMap[part];
          matches = true;
        }
      }
      
      if (matches) return total;
      return null;
    };

    // Fallback handler function so we can reuse it
    const respondWithBrowserFallback = (warningMsg: string, details?: string) => {
      console.warn(`Fallback triggered: ${warningMsg}. Details: ${details || ""}`);
      const transcritoSound = clientTranscript ? String(clientTranscript).trim() : "null";
      const cleanTranscriptVal = transcritoSound.toLowerCase();
      const cleanCorrectVal = String(correctAnswer).trim().toLowerCase();

      let isCorrect = false;
      if (cleanTranscriptVal !== "null" && cleanTranscriptVal !== "") {
        const audioNum = parsePortugueseNumber(cleanTranscriptVal);
        const correctNum = parsePortugueseNumber(cleanCorrectVal);

        if (audioNum !== null && correctNum !== null) {
          isCorrect = Math.round(audioNum) === Math.round(correctNum);
        } else {
          isCorrect = cleanTranscriptVal === cleanCorrectVal;
        }
      }

      const finalResultado = isCorrect ? "ACERTO" : "ERRO";

      return res.json({
        simulated: true,
        warning: warningMsg,
        item_estimulo: operation,
        gabarito_correto: String(correctAnswer),
        transcrit_do_audio: transcritoSound,
        transcrito_do_audio: transcritoSound,
        resultado: finalResultado,
        tempo_resposta_segundos: durationSeconds || 1.45,
        operacao: operation,
        resposta_aluno: transcritoSound,
        transcription: `[Web Speech Capturado] Aluno respondeu: "${transcritoSound}" (${finalResultado === "ACERTO" ? "Acertou!" : "Errou"})`
      });
    };

    let ai;
    try {
      ai = getGeminiClient();
    } catch (err: any) {
      return respondWithBrowserFallback(
        "Usando inteligência auditiva em tempo real com transcrição do navegador (Sem chave de Secrets da API Gemini).",
        err.message
      );
    }

    const systemInstruction = `Você é o motor de transcrição fonética puramente numérica do LExium Math. Sua única e absoluta função é ouvir o áudio gravado e extrair o número falado pelo usuário.

Regras de Operação Estritas:
1. Você NÃO tem acesso à operação matemática da tela e NÃO sabe o gabarito. Não tente adivinhar ou corrigir o usuário.
2. Identifique o último número falado de forma clara. 
   - Se o usuário disser "cinco", retorne estritamente: 5
   - Se o usuário disser "dezesseis", retorne estritamente: 16
   - Se o usuário disser "vinte e um", retorne estritamente: 21
3. Se houver apenas ruído de fundo, silêncio ou se nenhuma palavra numérica for identificada, retorne estritamente: null
4. Sua saída deve conter APENAS o número puro ou null. Não inclua pontos finais, saudações ou explicações.`;

    const promptText = `Ouça o áudio do aluno de forma independente de qualquer cálculo e extraia apenas o número dito em algarismos numéricos.
Responda estritamente com um objeto JSON válido e nada mais.
O campo deve ser "transcrito_do_audio" e o valor deve ser uma string.
Exemplos válidos:
{"transcrito_do_audio":"16"}
{"transcrito_do_audio":"null"}`;

    const audioPart = {
      inlineData: {
        mimeType: mimeType || "audio/webm",
        data: audioBase64
      }
    };

    console.log(`Sending evaluation request to Gemini API. Model: gemini-3.5-flash`);

    try {
      const response = await ai.models.generateContent({
        model: "gemini-3.5-flash",
        contents: {
          parts: [
            audioPart,
            { text: promptText }
          ]
        },
        config: {
          systemInstruction,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              transcrito_do_audio: { type: Type.STRING, description: "Número pronunciado em algarismos (ex: '20', '16') ou a palavra 'null' se incompreensível/silêncio/ruído." }
            },
            required: ["transcrito_do_audio"]
          }
        }
      });

      const outputText = typeof response.text === "string"
        ? response.text
        : typeof (response as any).outputText === "string"
          ? (response as any).outputText
          : JSON.stringify(response);

      console.log("Gemini API raw response text:", outputText);

      let parsedResult;
      try {
        parsedResult = JSON.parse(outputText);
      } catch (parseError) {
        console.error("Failed to parse Gemini JSON output structure:", outputText);
        // Fallback parse attempts
        const match = outputText.match(/\{[\s\S]*\}/);
        if (match) {
          parsedResult = JSON.parse(match[0]);
        } else {
          throw new Error("Invalid output format from Gemini");
        }
      }

      const transcritoSound = parsedResult.transcrito_do_audio !== undefined && parsedResult.transcrito_do_audio !== null
        ? String(parsedResult.transcrito_do_audio).trim()
        : "null";

      // Lógica determinística e blindada contra alucinações (rodando no back-end)
      const cleanTranscription = transcritoSound.toLowerCase();
      const cleanCorrectAnswer = String(correctAnswer).trim().toLowerCase();

      let isCorrect = false;
      if (cleanTranscription !== "null" && cleanTranscription !== "") {
        const parsedAudioNum = parsePortugueseNumber(cleanTranscription);
        const parsedCorrectNum = parsePortugueseNumber(cleanCorrectAnswer);
        
        if (parsedAudioNum !== null && parsedCorrectNum !== null) {
          isCorrect = Math.round(parsedAudioNum) === Math.round(parsedCorrectNum);
        } else {
          isCorrect = cleanTranscription === cleanCorrectAnswer;
        }
      }

      const finalResultado = isCorrect ? "ACERTO" : "ERRO";

      return res.json({
        simulated: false,
        item_estimulo: operation,
        gabarito_correto: String(correctAnswer),
        transcrit_do_audio: transcritoSound,
        transcrito_do_audio: transcritoSound,
        resultado: finalResultado,
        tempo_resposta_segundos: Number(durationSeconds) || 1.45,
        // Compatibilidade legada para o frontend antigo
        operacao: operation,
        resposta_aluno: transcritoSound,
        transcription: `Transcrito de áudio: "${transcritoSound}" (${finalResultado})`
      });
    } catch (geminiError: any) {
      console.error("Gemini API error. Falling back to browser transcription:", geminiError);
      return respondWithBrowserFallback(
        "Processado via transcrição do navegador (com fallback de segurança devido à instabilidade temporária na API Gemini).",
        geminiError.message
      );
    }

  } catch (error: any) {
    console.error("Error evaluating student math audio:", error);
    res.status(500).json({
      error: "Ocorreu um erro ao avaliar o áudio do aluno.",
      details: error.message
    });
  }
});

// Configure Vite or file serving
const startServer = async () => {
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    // Serve index.html for any SPA routes
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[LExium Server] Rodando no endereço http://localhost:${PORT}`);
  });
};

if (process.env.VERCEL !== "1") {
  startServer().catch((err) => {
    console.error("Houve uma falha ao iniciar o servidor express:", err);
  });
}

export default app;

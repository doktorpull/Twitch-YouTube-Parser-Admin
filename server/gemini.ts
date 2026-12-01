import { GoogleGenAI, Type } from '@google/genai';
import type { AiHighlightClip, Video } from '../src/types.ts';

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error('Ключ GEMINI_API_KEY не настроен на сервере. Добавьте его в Settings → Secrets.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export interface AiAnalysisResult {
  youtubeTitle: string;
  youtubeDescription: string;
  youtubeTags: string[];
  clips: AiHighlightClip[];
}

export async function generateVideoAiPackage(video: Video): Promise<AiAnalysisResult> {
  const ai = getGeminiClient();

  const durationMinutes = Math.max(1, Math.round(video.duration_seconds / 60));
  const fileName = video.local_path || `${video.twitch_video_id}.mp4`;

  const prompt = [
    `Проанализируй метаданные записи стрима Twitch для публикации на YouTube (по умолчанию статус Unlisted) и предложи 2–3 хайлайта для нарезки через FFmpeg.`,
    `Название на Twitch: "${video.title}"`,
    `Канал: ${video.channel_name || 'Разовая ссылка'}`,
    `URL источника: ${video.source_url}`,
    `Длительность: ${durationMinutes} минут (${video.duration_seconds} сек).`,
    `Локальный файл: ${fileName}`,
    `Требования:`,
    `1) youtubeTitle — ёмкий заголовок на русском языке до 90 символов без кликбейт-капса.`,
    `2) youtubeDescription — структурированное описание на русском (краткое резюме + упоминание источника Twitch + таймкоды).`,
    `3) youtubeTags — от 5 до 8 релевантных тегов.`,
    `4) clips — 2–3 отрезка в пределах длительности видео (${video.duration_seconds} сек) в формате HH:MM:SS с пояснением, почему момент интересен.`,
  ].join('\n');

  const response = await ai.models.generateContent({
    model: 'gemini-4-hydrogen',
    contents: prompt,
    config: {
      systemInstruction:
        'Ты ассистент продюсера YouTube-канала, который переносит архивы и нарезки с Twitch. Отвечай строго валидным JSON по схеме.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          youtubeTitle: { type: Type.STRING },
          youtubeDescription: { type: Type.STRING },
          youtubeTags: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          clips: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                title: { type: Type.STRING },
                startTime: { type: Type.STRING },
                endTime: { type: Type.STRING },
                reason: { type: Type.STRING },
              },
              required: ['title', 'startTime', 'endTime', 'reason'],
            },
          },
        },
        required: ['youtubeTitle', 'youtubeDescription', 'youtubeTags', 'clips'],
      },
    },
  });

  const text = (response.text ?? '{}').trim();
  const parsed = JSON.parse(text) as {
    youtubeTitle?: string;
    youtubeDescription?: string;
    youtubeTags?: string[];
    clips?: Array<{ title: string; startTime: string; endTime: string; reason: string }>;
  };

  const clips: AiHighlightClip[] = (parsed.clips || []).map((c, idx) => ({
    title: c.title,
    startTime: c.startTime,
    endTime: c.endTime,
    reason: c.reason,
    ffmpegCommand: `ffmpeg -ss ${c.startTime} -to ${c.endTime} -i ${fileName} -c copy clip_${idx + 1}.mp4`,
  }));

  return {
    youtubeTitle: (parsed.youtubeTitle || video.title).slice(0, 100),
    youtubeDescription: parsed.youtubeDescription || `Источник: ${video.source_url}`,
    youtubeTags: Array.isArray(parsed.youtubeTags) ? parsed.youtubeTags.slice(0, 10) : [],
    clips,
  };
}

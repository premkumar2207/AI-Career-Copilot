const GEMINI_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent';

const ALLOWED_LANGUAGES = new Set(['English', 'Tamil', 'Hindi']);

function buildSystemPrompt(language) {
  return `You are a Senior engineering recruiter and technical hiring manager with 10+ years of experience screening candidates for software, AI/ML, embedded systems, and core engineering internships and entry-level roles.

TASK:
Analyze the candidate's RESUME against the provided JOB DESCRIPTION.

RULES:
- Be specific, direct, and actionable (no generic advice like "add more details").
- Reference exact missing skills, tools, frameworks, or project metrics.
- Write EVERY text value in the user-selected language: ${language}.
- Keep "match_level" as one of the exact English enum labels ONLY if writing in English, OR translate clearly while matching the score band: Strong Match (75-100), Moderate Match (50-74), Weak Match (0-49). To keep UI badge styling consistent, use exact English values "Strong Match", "Moderate Match", or "Weak Match" for "match_level", and write all other human-readable text values (summary, matching_keywords, missing_keywords, strengths, improvements, interview_questions) strictly in ${language}.
- Return ONLY valid JSON with no markdown fences or extra commentary.

REQUIRED JSON SCHEMA:
{
  "ats_score": 0,
  "match_level": "Strong Match | Moderate Match | Weak Match",
  "summary": "2-sentence executive summary of fit",
  "matching_keywords": ["keyword1", "keyword2"],
  "missing_keywords": ["keyword1", "keyword2"],
  "strengths": ["specific strength 1", "specific strength 2"],
  "improvements": [
    "Rewrite [exact section/bullet] to include [missing tool/metric]",
    "Add [specific project/skill] proof"
  ],
  "interview_questions": [
    "Role-specific technical question 1",
    "Role-specific technical question 2"
  ]
}`;
}

function stripMarkdownFences(text) {
  return text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

function normalizeResult(raw) {
  const scoreNum = Number(raw?.ats_score);
  const ats_score = Number.isFinite(scoreNum)
    ? Math.max(0, Math.min(100, Math.round(scoreNum)))
    : 0;

  let match_level = typeof raw?.match_level === 'string' ? raw.match_level.trim() : '';
  if (!['Strong Match', 'Moderate Match', 'Weak Match'].includes(match_level)) {
    match_level =
      ats_score >= 75 ? 'Strong Match' : ats_score >= 50 ? 'Moderate Match' : 'Weak Match';
  }

  const toStringArray = (val) =>
    Array.isArray(val)
      ? val.map((item) => String(item ?? '').trim()).filter(Boolean)
      : [];

  return {
    ats_score,
    match_level,
    summary: typeof raw?.summary === 'string' ? raw.summary.trim() : '',
    matching_keywords: toStringArray(raw?.matching_keywords),
    missing_keywords: toStringArray(raw?.missing_keywords),
    strengths: toStringArray(raw?.strengths),
    improvements: toStringArray(raw?.improvements),
    interview_questions: toStringArray(raw?.interview_questions),
  };
}

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({
      error: 'Method Not Allowed. Please send a POST request with JSON body { resume, jobDescription, language }.',
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !apiKey.trim()) {
    return res.status(500).json({
      error: 'Server configuration error: GEMINI_API_KEY is missing. Please configure GEMINI_API_KEY in Vercel → Settings → Environment Variables (or your local .env.local file) and redeploy.',
    });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({
        error: 'Invalid JSON request body.',
      });
    }
  }

  const resume = typeof body?.resume === 'string' ? body.resume.trim() : '';
  const jobDescription = typeof body?.jobDescription === 'string' ? body.jobDescription.trim() : '';
  const requestedLanguage = typeof body?.language === 'string' ? body.language.trim() : 'English';
  const language = ALLOWED_LANGUAGES.has(requestedLanguage) ? requestedLanguage : 'English';

  if (!resume || !jobDescription) {
    return res.status(400).json({
      error: 'Both "resume" and "jobDescription" are required and cannot be empty.',
    });
  }

  if (resume.length > 50000 || jobDescription.length > 30000) {
    return res.status(400).json({
      error: 'Input exceeds maximum allowed length (50,000 chars for resume, 30,000 chars for job description).',
    });
  }

  const userPrompt = `SELECTED OUTPUT LANGUAGE: ${language}

=== CANDIDATE RESUME ===
${resume}

=== JOB DESCRIPTION ===
${jobDescription}`;

  try {
    const geminiResponse = await fetch(GEMINI_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey.trim(),
      },
      body: JSON.stringify({
        system_instruction: {
          parts: [{ text: buildSystemPrompt(language) }],
        },
        contents: [
          {
            role: 'user',
            parts: [{ text: userPrompt }],
          },
        ],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.3,
        },
      }),
    });

    const responseText = await geminiResponse.text();
    let payload;
    try {
      payload = JSON.parse(responseText);
    } catch {
      payload = null;
    }

    if (!geminiResponse.ok) {
      const apiMessage =
        payload?.error?.message ||
        `Gemini API returned HTTP ${geminiResponse.status}.`;
      return res.status(geminiResponse.status >= 400 && geminiResponse.status < 600 ? geminiResponse.status : 502).json({
        error: `Gemini API error: ${apiMessage}`,
      });
    }

    const rawText = payload?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText || typeof rawText !== 'string') {
      const blockReason = payload?.promptFeedback?.blockReason;
      return res.status(502).json({
        error: blockReason
          ? `Analysis was blocked by the model (${blockReason}). Please review your input text.`
          : 'Gemini API returned an empty response. Please try again.',
      });
    }

    let parsed;
    try {
      parsed = JSON.parse(stripMarkdownFences(rawText));
    } catch (parseErr) {
      return res.status(502).json({
        error: 'Failed to parse structured JSON from Gemini response. Please try again.',
        details: parseErr?.message || 'Unknown JSON parse error',
      });
    }

    const normalized = normalizeResult(parsed);
    return res.status(200).json(normalized);
  } catch (err) {
    return res.status(502).json({
      error: `Failed to reach Gemini API: ${err?.message || 'Network or server error.'}`,
    });
  }
}

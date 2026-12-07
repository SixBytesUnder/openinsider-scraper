const axios = require('axios');
const { log } = require('./logger');

const DEFAULT_PRIMARY_MODEL = 'gemini-4-hydrogen';
const DEFAULT_FALLBACK_MODEL = 'gemini-3.8-flash';
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 2000;
const REQUEST_TIMEOUT_MS = 120000;

const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);
const NON_FALLBACK_STATUS_CODES = new Set([401, 403]);
const VALID_THINKING_LEVELS = new Set(['MINIMAL', 'LOW', 'MEDIUM', 'HIGH', 'XHIGH']);

/**
 * Sleeps for the specified number of milliseconds.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Determines whether an Axios error is transient and worth retrying on the same model.
 * @param {any} error
 * @returns {boolean}
 */
function isRetryableError(error) {
  const status = error.response?.status;
  if (status) {
    return RETRYABLE_STATUS_CODES.has(status);
  }
  return !error.response;
}

/**
 * Computes backoff delay in milliseconds, honoring Retry-After headers when present.
 * @param {number} attempt - Zero-based retry attempt index
 * @param {number} baseDelayMs
 * @param {any} error
 * @returns {number}
 */
function getRetryDelayMs(attempt, baseDelayMs, error) {
  const retryAfterHeader = error.response?.headers?.['retry-after'];
  if (retryAfterHeader) {
    const parsedSeconds = Number(retryAfterHeader);
    if (!Number.isNaN(parsedSeconds) && parsedSeconds > 0) {
      return parsedSeconds * 1000;
    }
  }
  const exponentialDelay = baseDelayMs * Math.pow(2, attempt);
  const jitter = Math.floor(Math.random() * 500);
  return exponentialDelay + jitter;
}

/**
 * Builds the request body for a specific Gemini model, applying thinkingConfig when compatible.
 * @param {string} prompt
 * @param {string} model
 * @param {string|null} thinkingLevel
 * @returns {object}
 */
function buildRequestBody(prompt, model, thinkingLevel) {
  const body = {
    contents: [
      {
        parts: [
          { text: prompt }
        ]
      }
    ]
  };

  if (!thinkingLevel) {
    return body;
  }

  // Legacy Gemini 2.5 models do not support thinkingLevel (they use thinkingBudget instead)
  if (model.startsWith('gemini-2.5')) {
    return body;
  }

  let effectiveLevel = thinkingLevel;
  // Gemini 3.x models support LOW, MEDIUM, HIGH (not XHIGH or MINIMAL on 3.8 Flash)
  if (model.startsWith('gemini-3')) {
    if (effectiveLevel === 'XHIGH') {
      effectiveLevel = 'HIGH';
    } else if (effectiveLevel === 'MINIMAL' && model.includes('3.8')) {
      effectiveLevel = 'LOW';
    }
  }

  body.generationConfig = {
    thinkingConfig: {
      thinkingLevel: effectiveLevel
    }
  };

  return body;
}

/**
 * Calls a single Gemini model with exponential backoff retries on transient failures.
 * @param {object} params
 * @param {string} params.model
 * @param {string} params.apiKey
 * @param {string} params.prompt
 * @param {string|null} params.thinkingLevel
 * @param {number} params.maxRetries
 * @param {number} params.baseDelayMs
 * @returns {Promise<{ text: string|null, status: number|null, errorMessage: string|null }>}
 */
async function callModelWithRetry({ model, apiKey, prompt, thinkingLevel, maxRetries, baseDelayMs }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const requestBody = buildRequestBody(prompt, model, thinkingLevel);
  const totalAttempts = maxRetries + 1;

  for (let attempt = 0; attempt < totalAttempts; attempt++) {
    try {
      const response = await axios.post(url, requestBody, {
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        timeout: REQUEST_TIMEOUT_MS
      });

      const parts = response.data?.candidates?.[0]?.content?.parts;
      if (Array.isArray(parts) && parts.length > 0) {
        const text = parts
          .filter(part => !part.thought && typeof part.text === 'string')
          .map(part => part.text)
          .join('')
          .trim();

        if (text) {
          return { text, status: response.status, errorMessage: null };
        }
      }

      const unexpectedMsg = `Unexpected response structure from API: ${JSON.stringify(response.data)}`;
      await log(`[Gemini] ${unexpectedMsg}`, true, false);
      return { text: null, status: response.status, errorMessage: unexpectedMsg };
    } catch (error) {
      const status = error.response?.status || null;
      const errMsg = error.response?.data?.error?.message || error.response?.data || error.message;
      const canRetry = attempt < maxRetries && isRetryableError(error);

      if (canRetry) {
        const delayMs = getRetryDelayMs(attempt, baseDelayMs, error);
        await log(
          `[Gemini] Attempt ${attempt + 1}/${totalAttempts} failed for ${model} (${status || 'network'}): ${errMsg}. Retrying in ${(delayMs / 1000).toFixed(1)}s...`,
          false,
          false
        );
        await sleep(delayMs);
        continue;
      }

      return { text: null, status, errorMessage: typeof errMsg === 'string' ? errMsg : JSON.stringify(errMsg) };
    }
  }

  return { text: null, status: null, errorMessage: 'Exhausted retries' };
}

/**
 * Sends insider trading data to Google Gemini for AI-driven analysis and insights.
 * @param {Array<Array<string>>} allRows - Array of trading row values
 * @returns {Promise<string|null>} Generated analysis markdown or null on error
 */
async function analyzeWithGemini(allRows) {
  const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
  const primaryModel = (process.env.GEMINI_MODEL || DEFAULT_PRIMARY_MODEL).trim();
  const fallbackModel = (
    process.env.GEMINI_FALLBACK_MODEL !== undefined
      ? process.env.GEMINI_FALLBACK_MODEL
      : DEFAULT_FALLBACK_MODEL
  ).trim();

  const rawThinkingLevel = (process.env.GEMINI_THINKING_LEVEL || '').trim().toUpperCase();
  let thinkingLevel = null;
  if (rawThinkingLevel) {
    if (VALID_THINKING_LEVELS.has(rawThinkingLevel)) {
      thinkingLevel = rawThinkingLevel;
    } else {
      await log(
        `[Gemini] Ignoring invalid GEMINI_THINKING_LEVEL="${process.env.GEMINI_THINKING_LEVEL}". Valid values: low, medium, high, xhigh, minimal.`,
        false,
        false
      );
    }
  }

  const parsedRetries = parseInt(process.env.GEMINI_MAX_RETRIES || String(DEFAULT_MAX_RETRIES), 10);
  const maxRetries = Number.isNaN(parsedRetries) || parsedRetries < 0 ? DEFAULT_MAX_RETRIES : parsedRetries;

  if (!GEMINI_API_KEY) {
    await log('[Gemini] No Gemini API key found in environment.', true);
    return null;
  }

  // Format all rows into JSON. JSON is highly structured and well-understood by Gemini for tabular data.
  const formattedData = allRows.map(r => ({
    Date: r[1] || r[0],
    Ticker: r[2],
    Company: r[3],
    Insider: r[4],
    Type: r[6],
    Price: r[7],
    Qty: r[8],
    Value: r[11]
  }));

  let dataString = JSON.stringify(formattedData);

  // Guard against oversized payload limits (e.g. 2 million characters)
  if (dataString.length > 2000000) {
    await log('[Gemini] Data string exceeds 2M characters, truncating older rows to fit prompt limits.');
    const safeRows = formattedData.slice(0, 15000);
    dataString = JSON.stringify(safeRows);
  }

  const prompt = `Analyze the following historical and recent insider trading data provided in JSON format. Based on purchases and sales of stocks (Trade Type: P for Purchase, S for Sale), provide an analysis. Find interesting patterns or anomalies in the whole dataset. Assume I have 10000 GBP cash available to invest and want to put in one stock with intention of a return in a week or two, which one or two stocks would you recommend for this purpose and why?
    This is for hypothetical investments and not financial advice. Give me a risk score for the investment out of 10.

Keep your response concise, actionable, and formatted for Discord (you can use bolding, bullet points, and basic markdown, but avoid complex markdown that might not render well or long paragraphs). Limit your response to 1500 characters so it fits nicely in a single Discord message.

Data:
${dataString}`;

  const modelsToTry = [primaryModel];
  if (fallbackModel && fallbackModel !== primaryModel) {
    modelsToTry.push(fallbackModel);
  }

  let lastError = null;

  for (let i = 0; i < modelsToTry.length; i++) {
    const model = modelsToTry[i];
    const isFallback = i > 0;

    if (isFallback) {
      await log(`[Gemini] Falling back to model: ${model}...`, false, false);
    }

    const result = await callModelWithRetry({
      model,
      apiKey: GEMINI_API_KEY,
      prompt,
      thinkingLevel,
      maxRetries,
      baseDelayMs: DEFAULT_BASE_DELAY_MS
    });

    if (result.text) {
      if (isFallback) {
        await log(`[Gemini] Analysis succeeded using fallback model (${model}).`, false, false);
      }
      return result.text;
    }

    lastError = { model, ...result };

    // Do not try fallback models on authentication/authorization errors
    if (result.status && NON_FALLBACK_STATUS_CODES.has(result.status)) {
      break;
    }

    if (i < modelsToTry.length - 1) {
      await log(
        `[Gemini] Primary model (${model}) failed: ${result.errorMessage}`,
        false,
        false
      );
    }
  }

  await log(
    `[Gemini] Error analyzing with Gemini (${lastError?.model || primaryModel}): ${lastError?.errorMessage || 'Unknown error'}`,
    true
  );
  return null;
}

module.exports = { analyzeWithGemini };

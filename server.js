const express = require("express");
const Decimal = require("decimal.js");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const CACHE_TTL_SECONDS = Number(process.env.CACHE_TTL_SECONDS || 1800);
const DEFAULT_MARGIN_PERCENT = Number(process.env.MARGIN_PERCENT || 2.5);
const FX_API_TIMEOUT_MS = Number(process.env.FX_API_TIMEOUT_MS || 5000);
const FX_API_RETRY_ATTEMPTS = Number(process.env.FX_API_RETRY_ATTEMPTS || 2);
const FX_API_BASE = "https://open.er-api.com/v6/latest";
const CURRENCY_CODE_REGEX = /^[A-Z]{3}$/;

const currencyDecimals = {
  BIF: 0,
  CLP: 0,
  DJF: 0,
  GNF: 0,
  JPY: 0,
  KMF: 0,
  KRW: 0,
  MGA: 0,
  PYG: 0,
  RWF: 0,
  UGX: 0,
  VND: 0,
  VUV: 0,
  XAF: 0,
  XOF: 0,
  XPF: 0
};

const cache = new Map();

const nowMs = () => Date.now();
const toIso = (ms) => new Date(ms).toISOString();

const normalizeCurrency = (value) =>
  typeof value === "string" ? value.trim().toUpperCase() : "";

const isValidCurrencyCode = (value) => CURRENCY_CODE_REGEX.test(value);

const roundToDecimals = (value, decimals) => {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
};

const getDecimals = (currency) =>
  Object.prototype.hasOwnProperty.call(currencyDecimals, currency)
    ? currencyDecimals[currency]
    : 2;

const isCacheValid = (entry) => entry && entry.expiresAt > nowMs();

const buildCacheEntry = (baseCurrency, rates, sourceTimestampMs) => {
  const fetchedAt = nowMs();
  return {
    baseCurrency,
    rates,
    sourceTimestampMs,
    fetchedAt,
    expiresAt: fetchedAt + CACHE_TTL_SECONDS * 1000
  };
};

class FxServiceError extends Error {
  constructor(code, message, details) {
    super(message || code);
    this.code = code;
    this.details = details;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const fetchWithTimeout = async (url, timeoutMs) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal });
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new FxServiceError("FX_API_TIMEOUT", "La API FX excedio el timeout.");
    }
    throw new FxServiceError("FX_API_NETWORK", "Error de red al consultar la API FX.");
  } finally {
    clearTimeout(timeout);
  }
};

const shouldRetry = (error, statusCode) => {
  if (error?.code === "FX_API_TIMEOUT" || error?.code === "FX_API_NETWORK") {
    return true;
  }
  if (statusCode === 429 || (statusCode >= 500 && statusCode <= 599)) {
    return true;
  }
  return false;
};

const fetchRatesFromApi = async (baseCurrency) => {
  let lastError;

  for (let attempt = 1; attempt <= FX_API_RETRY_ATTEMPTS; attempt += 1) {
    let response;
    try {
      response = await fetchWithTimeout(
        `${FX_API_BASE}/${baseCurrency}`,
        FX_API_TIMEOUT_MS
      );
    } catch (error) {
      lastError = error;
      if (attempt < FX_API_RETRY_ATTEMPTS && shouldRetry(error)) {
        await sleep(150 * attempt);
        continue;
      }
      throw error;
    }

    if (!response.ok) {
      lastError = new FxServiceError(
        "FX_API_HTTP",
        `La API FX devolvio ${response.status}.`,
        { status: response.status }
      );
      if (attempt < FX_API_RETRY_ATTEMPTS && shouldRetry(null, response.status)) {
        await sleep(150 * attempt);
        continue;
      }
      throw lastError;
    }

    let data;
    try {
      data = await response.json();
    } catch (_error) {
      throw new FxServiceError(
        "FX_API_BAD_RESPONSE",
        "La API FX devolvio JSON invalido."
      );
    }

    if (data.result === "error") {
      const errorType = data["error-type"];
      if (errorType === "unsupported-code") {
        throw new FxServiceError(
          "UNSUPPORTED_BASE_CURRENCY",
          "La moneda base no esta soportada por la API FX."
        );
      }
      throw new FxServiceError("FX_API_BAD_RESPONSE", "Respuesta de error de API FX.", {
        errorType
      });
    }

    if (data.result !== "success" || !data.rates) {
      throw new FxServiceError(
        "FX_API_BAD_RESPONSE",
        "La API FX no devolvio tasas validas."
      );
    }

    const sourceTimestampMs = data.time_last_update_unix
      ? data.time_last_update_unix * 1000
      : nowMs();
    return buildCacheEntry(baseCurrency, data.rates, sourceTimestampMs);
  }

  throw (
    lastError ||
    new FxServiceError("FX_API_UNKNOWN", "No se pudo obtener tasas de cambio.")
  );
};

const getRates = async ({ baseCurrency, forceRefresh }) => {
  const cached = cache.get(baseCurrency);
  if (!forceRefresh && isCacheValid(cached)) {
    return { ...cached, fromCache: true, stale: false };
  }

  try {
    const fresh = await fetchRatesFromApi(baseCurrency);
    cache.set(baseCurrency, fresh);
    return { ...fresh, fromCache: false, stale: false };
  } catch (error) {
    if (cached) {
      return { ...cached, fromCache: true, stale: true, error };
    }
    throw error;
  }
};

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

app.get("/rates/status", (req, res) => {
  const baseCurrency = normalizeCurrency(req.query.base);
  if (baseCurrency) {
    const entry = cache.get(baseCurrency);
    if (!entry) {
      return res.status(404).json({
        error: "CACHE_MISS",
        message: `No hay tasas en cache para ${baseCurrency}.`
      });
    }
    return res.json({
      baseCurrency,
      fetchedAt: toIso(entry.fetchedAt),
      sourceTimestamp: toIso(entry.sourceTimestampMs),
      expiresAt: toIso(entry.expiresAt),
      ageSeconds: Math.floor((nowMs() - entry.fetchedAt) / 1000),
      ttlSeconds: CACHE_TTL_SECONDS,
      isExpired: !isCacheValid(entry)
    });
  }

  const all = Array.from(cache.values()).map((entry) => ({
    baseCurrency: entry.baseCurrency,
    fetchedAt: toIso(entry.fetchedAt),
    sourceTimestamp: toIso(entry.sourceTimestampMs),
    expiresAt: toIso(entry.expiresAt),
    ageSeconds: Math.floor((nowMs() - entry.fetchedAt) / 1000),
    ttlSeconds: CACHE_TTL_SECONDS,
    isExpired: !isCacheValid(entry)
  }));

  return res.json({ caches: all });
});

app.post("/rates/refresh", async (req, res) => {
  const baseCurrency = normalizeCurrency(req.body?.baseCurrency || "USD");
  if (!isValidCurrencyCode(baseCurrency)) {
    return res.status(400).json({
      error: "INVALID_BASE_CURRENCY",
      message: "Debe indicar una moneda base valida de 3 letras."
    });
  }

  try {
    const entry = await getRates({ baseCurrency, forceRefresh: true });
    return res.json({
      baseCurrency,
      fetchedAt: toIso(entry.fetchedAt),
      sourceTimestamp: toIso(entry.sourceTimestampMs),
      expiresAt: toIso(entry.expiresAt),
      fromCache: entry.fromCache
    });
  } catch (error) {
    if (error?.code === "UNSUPPORTED_BASE_CURRENCY") {
      return res.status(422).json({
        error: "UNSUPPORTED_BASE_CURRENCY",
        message: `La moneda base ${baseCurrency} no esta soportada.`
      });
    }
    return res.status(502).json({
      error: "FX_API_UNAVAILABLE",
      message: "No se pudo actualizar la tasa desde la API externa.",
      details: error?.code || "UNKNOWN"
    });
  }
});

app.post("/convert", async (req, res) => {
  const amount = Number(req.body?.amount);
  const baseCurrency = normalizeCurrency(req.body?.baseCurrency);
  const targetCurrencies = Array.isArray(req.body?.targetCurrencies)
    ? req.body.targetCurrencies.map(normalizeCurrency).filter(Boolean)
    : [];
  const uniqueTargetCurrencies = [...new Set(targetCurrencies)];
  const marginPercent =
    req.body?.marginPercent !== undefined
      ? Number(req.body.marginPercent)
      : DEFAULT_MARGIN_PERCENT;

  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({
      error: "INVALID_AMOUNT",
      message: "El monto debe ser un numero mayor que cero."
    });
  }
  if (!isValidCurrencyCode(baseCurrency)) {
    return res.status(400).json({
      error: "INVALID_BASE_CURRENCY",
      message: "La moneda base debe tener 3 letras."
    });
  }
  if (!uniqueTargetCurrencies.length) {
    return res.status(400).json({
      error: "INVALID_TARGETS",
      message: "Debe indicar al menos una moneda destino."
    });
  }
  const invalidTargetCodes = uniqueTargetCurrencies.filter(
    (currency) => !isValidCurrencyCode(currency)
  );
  if (invalidTargetCodes.length) {
    return res.status(400).json({
      error: "INVALID_TARGET_CURRENCY",
      message: "Una o mas monedas destino tienen formato invalido.",
      invalid: invalidTargetCodes
    });
  }
  if (!Number.isFinite(marginPercent) || marginPercent < 0) {
    return res.status(400).json({
      error: "INVALID_MARGIN",
      message: "El margen debe ser un numero mayor o igual a cero."
    });
  }

  let rates;
  try {
    const entry = await getRates({ baseCurrency, forceRefresh: false });
    rates = entry;
  } catch (error) {
    if (error?.code === "UNSUPPORTED_BASE_CURRENCY") {
      return res.status(422).json({
        error: "UNSUPPORTED_BASE_CURRENCY",
        message: `La moneda base ${baseCurrency} no esta soportada.`
      });
    }
    return res.status(502).json({
      error: "FX_API_UNAVAILABLE",
      message: "No se pudo obtener tasas de cambio.",
      details: error?.code || "No hay cache disponible."
    });
  }

  const missingCurrencies = uniqueTargetCurrencies.filter(
    (currency) => !rates.rates[currency]
  );
  if (missingCurrencies.length) {
    return res.status(422).json({
      error: "UNSUPPORTED_CURRENCY",
      message: "Una o mas monedas destino no estan soportadas.",
      unsupported: missingCurrencies
    });
  }

  const conversions = uniqueTargetCurrencies.map((currency) => {
    const rate = rates.rates[currency];
    const decimals = getDecimals(currency);
    const gross = new Decimal(amount)
      .mul(new Decimal(rate))
      .mul(new Decimal(1).plus(new Decimal(marginPercent).div(100)));
    const rounded = gross.toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP);
    return {
      currency,
      rate,
      marginPercent,
      decimals,
      amount: Number(rounded.toString()),
      amountFormatted: rounded.toFixed(decimals)
    };
  });

  return res.json({
    base: {
      amount,
      currency: baseCurrency
    },
    conversions,
    metadata: {
      fetchedAt: toIso(rates.fetchedAt),
      sourceTimestamp: toIso(rates.sourceTimestampMs),
      expiresAt: toIso(rates.expiresAt),
      fromCache: rates.fromCache,
      stale: rates.stale || false,
      marginPercent
    }
  });
});

app.use((error, _req, res, _next) => {
  console.error("UNHANDLED_ERROR", error);
  res.status(500).json({
    error: "INTERNAL_ERROR",
    message: "Error inesperado."
  });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`FX service running on port ${PORT}`);
  });
}

module.exports = {
  app,
  __internal: {
    cache,
    buildCacheEntry,
    isValidCurrencyCode,
    fetchRatesFromApi
  }
};

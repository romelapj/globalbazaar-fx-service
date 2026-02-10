const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const { app, __internal } = require("../server");

const okResponse = (body) => ({
  ok: true,
  status: 200,
  json: async () => body
});

const errorResponse = (status) => ({
  ok: false,
  status,
  json: async () => ({})
});

const setFetchSequence = (sequence) => {
  let index = 0;
  global.fetch = async () => {
    const item = sequence[index];
    index += 1;
    if (!item) {
      throw new Error("Missing mocked fetch response");
    }
    if (item instanceof Error) {
      throw item;
    }
    return item;
  };
  return () => index;
};

test.beforeEach(() => {
  __internal.cache.clear();
});

test("convierte multiples monedas con margen y metadata", async () => {
  setFetchSequence([
    okResponse({
      result: "success",
      time_last_update_unix: 1700000000,
      rates: {
        USD: 1,
        BRL: 5,
        MXN: 17.5
      }
    })
  ]);

  const response = await request(app).post("/convert").send({
    amount: 100,
    baseCurrency: "USD",
    targetCurrencies: ["BRL", "MXN"],
    marginPercent: 2.5
  });

  assert.equal(response.status, 200);
  assert.equal(response.body.base.currency, "USD");
  assert.equal(response.body.conversions.length, 2);
  assert.equal(response.body.conversions[0].currency, "BRL");
  assert.equal(response.body.conversions[0].amountFormatted, "512.50");
  assert.equal(response.body.conversions[1].currency, "MXN");
  assert.equal(response.body.metadata.marginPercent, 2.5);
  assert.equal(response.body.metadata.fromCache, false);
});

test("usa cache en solicitudes consecutivas sin volver a pegarle a la API", async () => {
  const getFetchCalls = setFetchSequence([
    okResponse({
      result: "success",
      time_last_update_unix: 1700000000,
      rates: {
        USD: 1,
        COP: 4000
      }
    })
  ]);

  const payload = {
    amount: 10,
    baseCurrency: "USD",
    targetCurrencies: ["COP"],
    marginPercent: 2
  };

  const first = await request(app).post("/convert").send(payload);
  const second = await request(app).post("/convert").send(payload);

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(first.body.metadata.fromCache, false);
  assert.equal(second.body.metadata.fromCache, true);
  assert.equal(getFetchCalls(), 1);
});

test("cuando falla la API y hay cache expirado responde stale", async () => {
  setFetchSequence([
    okResponse({
      result: "success",
      time_last_update_unix: 1700000000,
      rates: {
        USD: 1,
        ARS: 1000
      }
    })
  ]);

  await request(app).post("/convert").send({
    amount: 5,
    baseCurrency: "USD",
    targetCurrencies: ["ARS"],
    marginPercent: 1
  });

  const cached = __internal.cache.get("USD");
  cached.expiresAt = Date.now() - 10;

  setFetchSequence([new Error("network down")]);

  const response = await request(app).post("/convert").send({
    amount: 5,
    baseCurrency: "USD",
    targetCurrencies: ["ARS"]
  });

  assert.equal(response.status, 200);
  assert.equal(response.body.metadata.fromCache, true);
  assert.equal(response.body.metadata.stale, true);
});

test("retorna 422 para moneda base no soportada", async () => {
  setFetchSequence([
    okResponse({
      result: "error",
      "error-type": "unsupported-code"
    })
  ]);

  const response = await request(app).post("/convert").send({
    amount: 20,
    baseCurrency: "ZZZ",
    targetCurrencies: ["USD"]
  });

  assert.equal(response.status, 422);
  assert.equal(response.body.error, "UNSUPPORTED_BASE_CURRENCY");
});

test("retorna 400 para moneda destino con formato invalido", async () => {
  const response = await request(app).post("/convert").send({
    amount: 20,
    baseCurrency: "USD",
    targetCurrencies: ["US", "COP"]
  });

  assert.equal(response.status, 400);
  assert.equal(response.body.error, "INVALID_TARGET_CURRENCY");
});

test("retorna 502 cuando no hay cache y la API no esta disponible", async () => {
  setFetchSequence([new Error("dns error")]);

  const response = await request(app).post("/convert").send({
    amount: 20,
    baseCurrency: "USD",
    targetCurrencies: ["COP"]
  });

  assert.equal(response.status, 502);
  assert.equal(response.body.error, "FX_API_UNAVAILABLE");
});

test("retorna 502 en refresh cuando falla la API", async () => {
  setFetchSequence([errorResponse(503), errorResponse(503)]);

  const response = await request(app).post("/rates/refresh").send({
    baseCurrency: "USD"
  });

  assert.equal(response.status, 502);
  assert.equal(response.body.error, "FX_API_UNAVAILABLE");
});

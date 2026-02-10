# GlobalBazaar FX Service (prototipo)

Servicio backend para precios multidivisa con cache y margen configurable. Convierte un monto base a multiples monedas destino y devuelve metadata sobre la tasa utilizada y su frescura.

## Requisitos

- Node.js >= 18

## Instalacion

```bash
npm install
```

## Configuracion

Variables de entorno opcionales:

- `PORT`: puerto del servidor (default: 3000)
- `CACHE_TTL_SECONDS`: tiempo de vida del cache en segundos (default: 1800)
- `MARGIN_PERCENT`: margen aplicado en porcentaje (default: 2.5)
- `FX_API_TIMEOUT_MS`: timeout de consulta a API externa en ms (default: 5000)
- `FX_API_RETRY_ATTEMPTS`: intentos maximos ante fallos transitorios (default: 2)

## Ejecutar

```bash
npm start
```

## Pruebas

```bash
npm test
```

## Endpoints

### `POST /convert`

Convierte un monto base a multiples monedas.

**Body**

```json
{
  "amount": 99.99,
  "baseCurrency": "USD",
  "targetCurrencies": ["BRL", "MXN", "ARS", "COP"],
  "marginPercent": 2.5
}
```

**Response (ejemplo)**

```json
{
  "base": { "amount": 99.99, "currency": "USD" },
  "conversions": [
    {
      "currency": "BRL",
      "rate": 5.02,
      "marginPercent": 2.5,
      "decimals": 2,
      "amount": 515.24,
      "amountFormatted": "515.24"
    }
  ],
  "metadata": {
    "fetchedAt": "2026-02-10T19:00:00.000Z",
    "sourceTimestamp": "2026-02-10T18:00:00.000Z",
    "expiresAt": "2026-02-10T19:30:00.000Z",
    "fromCache": true,
    "stale": false,
    "marginPercent": 2.5
  }
}
```

### `GET /rates/status`

Retorna el estado del cache. Puedes filtrar por moneda base:

```
GET /rates/status?base=USD
```

### `POST /rates/refresh`

Fuerza una actualizacion manual:

```json
{
  "baseCurrency": "USD"
}
```

### `GET /health`

Salud del servicio.

## Ejemplos de errores

### 400 - formato invalido

```json
{
  "error": "INVALID_TARGET_CURRENCY",
  "message": "Una o mas monedas destino tienen formato invalido.",
  "invalid": ["US"]
}
```

### 422 - moneda no soportada

```json
{
  "error": "UNSUPPORTED_BASE_CURRENCY",
  "message": "La moneda base ZZZ no esta soportada."
}
```

### 502 - proveedor no disponible

```json
{
  "error": "FX_API_UNAVAILABLE",
  "message": "No se pudo obtener tasas de cambio.",
  "details": "FX_API_NETWORK"
}
```

## Ejemplos de solicitudes

```bash
curl -X POST http://localhost:3000/convert \
  -H "Content-Type: application/json" \
  -d '{"amount":99.99,"baseCurrency":"USD","targetCurrencies":["BRL","MXN","ARS","COP"]}'
```

```bash
curl http://localhost:3000/rates/status?base=USD
```

```bash
curl -X POST http://localhost:3000/rates/refresh \
  -H "Content-Type: application/json" \
  -d '{"baseCurrency":"USD"}'
```

## Estrategia de cache y frecuencia

- Cache en memoria por moneda base.
- `CACHE_TTL_SECONDS` controla la vida util del cache; default 30 minutos.
- Se evita golpear la API externa en cada solicitud; solo se renueva cuando expira o se solicita manualmente.
- En caso de fallo al refrescar, el servicio intenta usar la ultima tasa disponible y marca `stale: true`.
- `GET /rates/status` permite validar frescura, expiracion y edad de datos.
- `POST /rates/refresh` permite actualizacion manual para pruebas o incidentes.

## Manejo de errores y casos extremos

- Moneda base o destinos invalidos: `400`
- Moneda base/destino con formato correcto pero no soportada por la fuente: `422`
- API externa no disponible y sin cache: `502`
- Timeout de proveedor, errores de red y 5xx/429 con reintentos controlados.

## Tradeoffs y mejoras futuras

- Se usa `decimal.js` para reducir riesgo de precision por punto flotante.
- Cache en memoria; en produccion se migraria a Redis o similar.
- Sin autenticacion ni rate limiting; agregaria seguridad y proteccion de abuso.
- Se podria agregar historial de tasas y alertas por variaciones de precio.

## Matriz de criterios de evaluacion

- Funcionalidad principal: `POST /convert` acepta monto/base/destinos, obtiene tasas externas y aplica margen.
- Cache inteligente: TTL configurable, cache por moneda base, fallback stale, estado y refresh manual.
- Errores/casos extremos: validaciones `400`, no soportadas `422`, proveedor caido `502`.
- Calidad de codigo: helpers separados para validacion, cache, resiliencia y conversion.
- Formato monetario: decimales por moneda y redondeo por `Decimal.ROUND_HALF_UP`.
- Transparencia de respuesta: `rate`, `marginPercent`, `fetchedAt`, `sourceTimestamp`, `expiresAt`, `fromCache`, `stale`.
- Documentacion: setup, configuracion, ejemplos de requests/responses y decisiones de diseno.

## Fuente de tipos de cambio

Se utiliza `https://open.er-api.com/` como proveedor gratuito de tasas.

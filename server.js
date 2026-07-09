require("dotenv").config();
const crypto = require("crypto");
const os = require("os");
const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");

function asNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0 ?
    value.trim() :
    "";
}

function normalizeMoney(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("Informe um valor de pagamento valido.");
  }
  return Math.round(amount * 100) / 100;
}

function normalizeStatementDescriptor(value) {
  const normalized = asNonEmptyString(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9 ]/g, "")
    .toUpperCase()
    .slice(0, 22);

  return normalized || "BUSCABAR";
}

function getAllowedOrigins() {
  return asNonEmptyString(process.env.CORS_ALLOWED_ORIGINS)
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

function isTruthyEnv(value) {
  const normalized = asNonEmptyString(value).toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function canonicalizePublicUrl(rawUrl, {stripTrailingSlash = false} = {}) {
  const trimmed = asNonEmptyString(rawUrl);
  if (!trimmed) {
    return "";
  }

  try {
    const url = new URL(trimmed);
    const hostname = url.hostname.toLowerCase();
    if (hostname.endsWith(".vercel.app")) {
      const hostWithoutSuffix = hostname.slice(0, -".vercel.app".length);
      const match = hostWithoutSuffix.match(/^(.+)-([a-z0-9]{8,})-[a-z0-9-]+$/);
      if (match) {
        url.hostname = `${match[1]}.vercel.app`;
      }
    }

    const value = url.toString();
    return stripTrailingSlash ? value.replace(/\/$/, "") : value;
  } catch (_) {
    return stripTrailingSlash ? trimmed.replace(/\/$/, "") : trimmed;
  }
}

function initializeFirebase() {
  if (admin.apps.length > 0) {
    return;
  }

  const projectIdFromEnv = asNonEmptyString(process.env.FIREBASE_PROJECT_ID);
  const serviceAccountJson = asNonEmptyString(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  const options = {};
  let parsedServiceAccount = null;

  if (serviceAccountJson) {
    parsedServiceAccount = JSON.parse(serviceAccountJson);
    options.credential = admin.credential.cert(parsedServiceAccount);
  } else if (asNonEmptyString(process.env.GOOGLE_APPLICATION_CREDENTIALS)) {
    options.credential = admin.credential.applicationDefault();
  }

  const projectId =
    projectIdFromEnv ||
    asNonEmptyString(parsedServiceAccount?.project_id) ||
    asNonEmptyString(parsedServiceAccount?.projectId);

  if (projectId) {
    options.projectId = projectId;
  }

  if (!options.credential) {
    throw new Error(
      "Firebase Admin nao configurado. Defina FIREBASE_SERVICE_ACCOUNT_JSON " +
        "ou GOOGLE_APPLICATION_CREDENTIALS no ambiente do backend.",
    );
  }

  if (!options.projectId) {
    throw new Error(
      "Firebase Admin sem projectId. Defina FIREBASE_PROJECT_ID ou use uma " +
        "service account com project_id valido.",
    );
  }

  admin.initializeApp(options);
}

initializeFirebase();

const firestore = admin.firestore();
const app = express();

const allowedOrigins = getAllowedOrigins();
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
      callback(null, true);
      return;
    }
    callback(new Error("Origem nao permitida pelo backend."));
  },
}));
app.use(express.json({limit: "1mb"}));

function getLocalIpv4() {
  const interfaces = os.networkInterfaces();
  const candidates = [];

  for (const entries of Object.values(interfaces)) {
    if (!Array.isArray(entries)) {
      continue;
    }
    for (const entry of entries) {
      if (!entry || entry.family !== "IPv4" || entry.internal) {
        continue;
      }
      const address = asNonEmptyString(entry.address);
      if (!address) {
        continue;
      }
      if (/^169\.254\./.test(address)) {
        continue;
      }
      candidates.push(address);
    }
  }

  const privateCandidate = candidates.find((address) => (
    /^10\./.test(address) ||
    /^192\.168\./.test(address) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(address)
  ));
  if (privateCandidate) {
    return privateCandidate;
  }

  return candidates[0] || "";
}

function buildBackUrls() {
  const success = canonicalizePublicUrl(
    process.env.MERCADO_PAGO_SUCCESS_URL,
    {stripTrailingSlash: true},
  );
  const pending = canonicalizePublicUrl(
    process.env.MERCADO_PAGO_PENDING_URL,
    {stripTrailingSlash: true},
  );
  const failure = canonicalizePublicUrl(
    process.env.MERCADO_PAGO_FAILURE_URL,
    {stripTrailingSlash: true},
  );

  if (!success || !pending || !failure) {
    return null;
  }

  return {success, pending, failure};
}

function isPrivateHostname(hostname) {
  const normalized = asNonEmptyString(hostname).toLowerCase();
  if (!normalized) {
    return true;
  }

  if (normalized === "localhost" || normalized.endsWith(".local")) {
    return true;
  }

  return (
    /^127\./.test(normalized) ||
    /^10\./.test(normalized) ||
    /^192\.168\./.test(normalized) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(normalized)
  );
}

function getWebhookUrl() {
  const candidates = [
    canonicalizePublicUrl(process.env.MERCADO_PAGO_WEBHOOK_URL, {stripTrailingSlash: true}),
    canonicalizePublicUrl(process.env.BACKEND_PUBLIC_URL, {stripTrailingSlash: true}),
  ];

  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }

    try {
      const normalized = candidate.replace(/\/$/, "");
      const url = new URL(
        normalized.endsWith("/api/mercado-pago/webhook") ?
          normalized :
          `${normalized}/api/mercado-pago/webhook`,
      );

      // Mercado Pago rejeita URLs locais/privadas como webhook.
      if (url.protocol !== "https:" || isPrivateHostname(url.hostname)) {
        continue;
      }

      return url.toString();
    } catch (_) {
      continue;
    }
  }

  return "";
}

async function mercadoPagoFetch(path, options = {}) {
  const accessToken = asNonEmptyString(process.env.MERCADO_PAGO_ACCESS_TOKEN);
  if (!accessToken) {
    throw new Error("Configure MERCADO_PAGO_ACCESS_TOKEN no backend externo.");
  }

  const response = await fetch(`https://api.mercadopago.com${path}`, {
    method: options.method || "GET",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
    body: options.body,
  });

  const text = await response.text();
  let payload = {};
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch (_) {
      payload = {message: text};
    }
  }

  if (!response.ok) {
    const errorMessage =
      payload.message ||
      payload.error ||
      payload.cause?.[0]?.description ||
      `Mercado Pago retornou erro ${response.status}.`;
    throw new Error(errorMessage);
  }

  return payload;
}

function buildCheckoutId(uid) {
  const normalizedUid = asNonEmptyString(uid);
  if (!normalizedUid) {
    throw new Error("Nao foi possivel gerar checkoutId sem uid.");
  }

  const encodedUid = Buffer.from(normalizedUid, "utf8").toString("base64url");
  const timestamp = Date.now().toString(36);
  const randomPart = crypto.randomUUID().replace(/-/g, "");
  return `bb_${encodedUid}_${timestamp}_${randomPart}`;
}

function extractUidFromCheckoutId(checkoutId) {
  const normalizedCheckoutId = asNonEmptyString(checkoutId);
  const parts = normalizedCheckoutId.split("_");
  if (parts.length !== 4 || parts[0] !== "bb" || !parts[1]) {
    return "";
  }

  try {
    return asNonEmptyString(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch (_) {
    return "";
  }
}

function getPartnerDisplayName(firebaseUser, body) {
  return (
    asNonEmptyString(body.nomeBar) ||
    asNonEmptyString(firebaseUser.name) ||
    asNonEmptyString(firebaseUser.email) ||
    "Parceiro BuscaBar"
  );
}

async function persistPaymentData(checkoutId, payment, origem) {
  const docRef = firestore.collection("pagamentos_checkout").doc(checkoutId);
  const approvedAt = asNonEmptyString(payment.date_approved);

  const update = {
    checkoutId,
    mercadoPagoPaymentId: asNonEmptyString(String(payment.id || "")),
    externalReference: asNonEmptyString(payment.external_reference) || checkoutId,
    status: asNonEmptyString(payment.status) || "pending",
    statusDetail: asNonEmptyString(payment.status_detail),
    paymentMethodId: asNonEmptyString(payment.payment_method_id),
    paymentTypeId: asNonEmptyString(payment.payment_type_id),
    transactionAmount: Number(payment.transaction_amount || 0),
    transactionAmountRefunded: Number(payment.transaction_amount_refunded || 0),
    payerEmail: asNonEmptyString(payment.payer?.email),
    payerId: asNonEmptyString(String(payment.payer?.id || "")),
    atualizadoEm: admin.firestore.FieldValue.serverTimestamp(),
    origemUltimaAtualizacao: origem,
    rawLastStatus: {
      status: asNonEmptyString(payment.status),
      statusDetail: asNonEmptyString(payment.status_detail),
    },
  };

  if (approvedAt) {
    const approvedDate = new Date(approvedAt);
    if (!Number.isNaN(approvedDate.getTime())) {
      update.aprovadoEm = admin.firestore.Timestamp.fromDate(approvedDate);
    }
  }

  await docRef.set(update, {merge: true});
  const updatedSnapshot = await docRef.get();
  return updatedSnapshot.data() || update;
}

async function refreshCheckoutStatusByExternalReference(checkoutId) {
  const encodedReference = encodeURIComponent(checkoutId);
  const searchResponse = await mercadoPagoFetch(
    `/v1/payments/search?sort=date_created&criteria=desc&limit=1&external_reference=${encodedReference}`,
  );

  const firstPayment = Array.isArray(searchResponse.results) ?
    searchResponse.results[0] :
    null;

  if (!firstPayment || !firstPayment.id) {
    return {
      checkoutId,
      externalReference: checkoutId,
      status: "pending",
      statusDetail: "",
      mercadoPagoPaymentId: "",
      transactionAmount: 0,
    };
  }

  const fullPayment = await mercadoPagoFetch(`/v1/payments/${firstPayment.id}`);
  return {
    checkoutId,
    externalReference: asNonEmptyString(fullPayment.external_reference) || checkoutId,
    status: asNonEmptyString(fullPayment.status) || "pending",
    statusDetail: asNonEmptyString(fullPayment.status_detail),
    mercadoPagoPaymentId: asNonEmptyString(String(fullPayment.id || "")),
    transactionAmount: Number(fullPayment.transaction_amount || 0),
  };
}

async function verifyFirebaseUser(req, res, next) {
  try {
    const authorization = asNonEmptyString(req.headers.authorization);
    if (!authorization.startsWith("Bearer ")) {
      res.status(401).json({message: "Token Firebase nao informado."});
      return;
    }

    const token = authorization.substring("Bearer ".length).trim();
    if (!token) {
      res.status(401).json({message: "Token Firebase invalido."});
      return;
    }

    req.firebaseUser = await admin.auth().verifyIdToken(token);
    next();
  } catch (error) {
    res.status(401).json({
      message: error instanceof Error ?
        error.message :
        "Nao foi possivel validar a autenticacao.",
    });
  }
}

app.get("/health", (_req, res) => {
  res.json({ok: true});
});

app.get("/info", (_req, res) => {
  res.json({
    ok: true,
    ip: getLocalIpv4(),
  });
});

app.post("/api/mercado-pago/preference", verifyFirebaseUser, async (req, res) => {
  try {
    const body = req.body || {};
    const uidParceiro = asNonEmptyString(body.uidParceiro);
    if (!uidParceiro || uidParceiro !== req.firebaseUser.uid) {
      res.status(403).json({
        message: "A cobranca so pode ser criada para a conta autenticada.",
      });
      return;
    }

    const valor = normalizeMoney(body.valor);
    const nomeBar = getPartnerDisplayName(req.firebaseUser, body);
    const externalReference = buildCheckoutId(uidParceiro);
    const webhookUrl = getWebhookUrl();

    const preferencePayload = {
      items: [
        {
          title: asNonEmptyString(body.titulo) || "Divulgacao de promocao BuscaBar",
          description:
            asNonEmptyString(body.descricao) ||
            `Pagamento para publicar promocao de ${nomeBar}.`,
          quantity: 1,
          currency_id: "BRL",
          unit_price: valor,
          category_id: "others",
        },
      ],
      payer: {
        email: asNonEmptyString(req.firebaseUser.email),
      },
      metadata: {
        origem: "buscabar",
        uidParceiro,
        nomeBar,
        tipo: "divulgacao_promocao",
      },
      external_reference: externalReference,
      notification_url: webhookUrl || undefined,
      statement_descriptor: normalizeStatementDescriptor(
        process.env.MERCADO_PAGO_STATEMENT_DESCRIPTOR ||
        "BuscaBar",
      ),
      payment_methods: {
        excluded_payment_methods: [],
        excluded_payment_types: [],
        installments: 1,
      },
    };

    const backUrls = buildBackUrls();
    if (backUrls) {
      preferencePayload.back_urls = backUrls;
      preferencePayload.auto_return = "approved";
    }

    const preference = await mercadoPagoFetch("/checkout/preferences", {
      method: "POST",
      headers: {"X-Idempotency-Key": externalReference},
      body: JSON.stringify(preferencePayload),
    });

    res.json({
      checkoutId: externalReference,
      initPoint:
        asNonEmptyString(preference.init_point) ||
        asNonEmptyString(preference.sandbox_init_point),
      preferenceId: asNonEmptyString(preference.id),
      status: "pending",
      valor,
    });
  } catch (error) {
    res.status(500).json({
      message: error instanceof Error ?
        error.message :
        "Nao foi possivel criar a preferencia do Mercado Pago.",
    });
  }
});

app.get(
  "/api/mercado-pago/status/:checkoutId",
  verifyFirebaseUser,
  async (req, res) => {
    try {
      const checkoutId = asNonEmptyString(req.params.checkoutId);
      if (!checkoutId) {
        res.status(400).json({message: "Informe o checkoutId."});
        return;
      }

      const checkoutUid = extractUidFromCheckoutId(checkoutId);
      if (!checkoutUid) {
        res.status(400).json({message: "checkoutId invalido."});
        return;
      }

      if (checkoutUid !== req.firebaseUser.uid) {
        res.status(403).json({
          message: "Voce nao pode consultar esta cobranca.",
        });
        return;
      }

      const updated = await refreshCheckoutStatusByExternalReference(checkoutId);
      res.json({
        checkoutId,
        status: asNonEmptyString(updated.status) || "pending",
        statusDetail: asNonEmptyString(updated.statusDetail),
        paymentId: asNonEmptyString(updated.mercadoPagoPaymentId),
        valor: Number(updated.transactionAmount || 0),
      });
    } catch (error) {
      res.status(500).json({
        message: error instanceof Error ?
          error.message :
          "Nao foi possivel consultar o pagamento.",
      });
    }
  },
);

app.post("/api/mercado-pago/webhook", async (req, res) => {
  try {
    const topic = asNonEmptyString(
      req.query.type ||
      req.query.topic ||
      req.body?.type ||
      req.body?.topic,
    );

    if (topic && topic !== "payment") {
      res.status(200).json({received: true, ignored: true});
      return;
    }

    const paymentId = asNonEmptyString(
      req.query["data.id"] ||
      req.query.id ||
      req.body?.data?.id ||
      req.body?.id,
    );

    if (!paymentId) {
      res.status(200).json({received: true, ignored: true});
      return;
    }

    const payment = await mercadoPagoFetch(`/v1/payments/${paymentId}`);
    const checkoutId = asNonEmptyString(payment.external_reference);
    if (!checkoutId) {
      res.status(200).json({received: true, ignored: true});
      return;
    }

    await persistPaymentData(checkoutId, payment, "webhook");
    res.status(200).json({received: true});
  } catch (error) {
    console.error("Erro no webhook Mercado Pago:", error);
    res.status(500).json({
      received: false,
      error: error instanceof Error ?
        error.message :
        "Erro ao processar webhook",
    });
  }
});

const port = Number(process.env.PORT || 8080);
const host = asNonEmptyString(process.env.HOST) || "0.0.0.0";

if (require.main === module) {
  app.listen(port, host, () => {
    console.log(`Backend Mercado Pago rodando em http://${host}:${port}`);
  });
}

module.exports = app;

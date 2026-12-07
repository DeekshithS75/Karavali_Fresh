import mongoose from 'mongoose';
import app from './app.js';
import { config, validateRuntimeConfig } from './config.js';
import { CallAttemptModel, ConsumerModel, ConsumerSessionModel, FarmerModel, FarmerSubscriptionModel, InAppCallModel, MarketPriceObservationModel, NotificationModel, OtpChallengeModel, PendingRegistrationModel, ProduceModel, ProduceRequestModel, PushTokenModel, RateLimitModel, SessionModel } from './models/index.js';
import { initializeOcr, shutdownOcr } from './providers/ocr.js';

let startupStage = 'startup';

function sanitizeDiagnosticText(value: string) {
  let sanitized = value.replace(/mongodb(?:\+srv)?:\/\/[^\s"'`]+/gi, '[REDACTED_MONGODB_URI]');
  sanitized = sanitized.replace(/([a-z][a-z\d+.-]*:\/\/)[^/@\s]+:[^/@\s]+@/gi, '$1[REDACTED]@');

  const sensitiveValues = Object.entries(process.env)
    .filter(([name, secret]) => secret && /(SECRET|PASSWORD|TOKEN|API.?KEY|PRIVATE.?KEY|MONGODB_URI|DATABASE_URL)/i.test(name))
    .map(([, secret]) => secret)
    .filter((secret): secret is string => Boolean(secret))
    .sort((left, right) => right.length - left.length);
  for (const secret of sensitiveValues) sanitized = sanitized.split(secret).join('[REDACTED]');

  return sanitized;
}

function describeError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : 'UnknownError';
  const stack = error instanceof Error ? error.stack : undefined;
  return {
    name: sanitizeDiagnosticText(name),
    message: sanitizeDiagnosticText(message),
    stack: stack ? sanitizeDiagnosticText(stack) : undefined,
  };
}

function logStartupError(stage: string, error: unknown) {
  console.error('[STARTUP ERROR]', {
    Stage: stage,
    ...describeError(error),
    Timestamp: new Date().toISOString(),
  });
}

async function start() {
  startupStage = 'runtime_configuration_validation';
  console.info('[STARTUP] Runtime configuration validation started');
  validateRuntimeConfig();
  console.info('[STARTUP] Runtime configuration validation completed');

  if (!config.MONGODB_URI) throw new Error('MONGODB_URI is required to start the Farmer API');

  startupStage = 'mongodb_connection';
  console.info('[DATABASE] Connecting to MongoDB...');
  await mongoose.connect(config.MONGODB_URI, { autoIndex: false, serverSelectionTimeoutMS: 10_000 });
  console.info('[DATABASE] MongoDB connected successfully');

  startupStage = 'model_initialization';
  console.info('[DATABASE] Model initialization started');
  await Promise.all([CallAttemptModel, ConsumerModel, ConsumerSessionModel, FarmerModel, FarmerSubscriptionModel, InAppCallModel, MarketPriceObservationModel, NotificationModel, OtpChallengeModel, PendingRegistrationModel, ProduceModel, ProduceRequestModel, PushTokenModel, RateLimitModel, SessionModel].map((model) => model.init()));
  console.info('[DATABASE] Model initialization completed');

  startupStage = 'index_initialization';
  console.info('[DATABASE] Index initialization started');
  await Promise.all([CallAttemptModel.createIndexes(), ConsumerModel.createIndexes(), FarmerSubscriptionModel.createIndexes(), InAppCallModel.createIndexes(), NotificationModel.createIndexes(), ProduceRequestModel.createIndexes(), PushTokenModel.createIndexes()]);
  console.info('[DATABASE] Index initialization completed');

  startupStage = 'ocr_initialization';
  try {
    await initializeOcr();
  } catch (error) {
    // The API starts in fail-closed mode; capabilities report OCR unavailable.
    logStartupError(startupStage, error);
    process.stderr.write('Farmer OCR engine could not initialize; document registration is disabled.\n');
  }

  startupStage = 'express_server_listening';
  console.info('[SERVER] Starting API listener...');
  const server = app.listen(config.PORT, '0.0.0.0');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  console.info(`[SERVER] Farmer API listening on ${config.PORT}`);

  const close = async () => {
    server.close();
    await shutdownOcr();
    await mongoose.disconnect();
    process.exit(0);
  };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
}

start().catch((error: unknown) => {
  logStartupError(startupStage, error);
  process.exitCode = 1;
});

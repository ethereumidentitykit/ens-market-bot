import express from 'express';
import session from 'express-session';
import path from 'path';
import { gunzipSync } from 'zlib';
import { verifyMarketWebhook } from './middleware/marketWebhook';
import { generateNonce } from 'siwe';
import { getAddress, isAddress } from 'ethers';
import { config, validateConfig } from './utils/config';
import { logger } from './utils/logger';
import { MONITORED_CONTRACTS } from './config/contracts';
import { AlchemyService } from './services/alchemyService';
import { DatabaseService } from './services/databaseService';
import { ENSRegistration, ProcessedSale, ENSBid, ENSRenewal } from './types';
import { BidsProcessingService } from './services/bidsProcessingService';
import { GrailsApiService } from './services/grailsApiService';
import { TokenActivity } from './types/activity';
import { SchedulerService } from './services/schedulerService';
import { TwitterService } from './services/twitterService';
import { NewTweetFormatter } from './services/newTweetFormatter';
import { RateLimitService } from './services/rateLimitService';
import { ENSWorkerService } from './services/ensWorkerService';
import { APIToggleService } from './services/apiToggleService';
import { AutoTweetService } from './services/autoTweetService';
import { WorldTimeService } from './services/worldTimeService';
import { SiweService } from './services/siweService';
import { QuickNodeSalesService } from './services/quickNodeSalesService';
import { QuickNodeRegistrationService } from './services/quickNodeRegistrationService';
import { QuickNodeRenewalService } from './services/quickNodeRenewalService';
import { OpenSeaService } from './services/openSeaService';
import { ENSMetadataService } from './services/ensMetadataService';
import { DatabaseEventService } from './services/databaseEventService';
import pgSession from 'connect-pg-simple';
import cors from 'cors';
import helmet from 'helmet';
import {
  createAuthMiddleware,
  createOptionalAuthMiddleware,
  createAuthRateLimiter,
} from './middleware/auth';

// Extend express-session types
declare module 'express-session' {
  interface SessionData {
    nonce?: string;
    siweSessionId?: string;
    address?: string;
  }
}

async function startApplication(): Promise<void> {
  try {
    // Validate configuration
    validateConfig();
    logger.info('Configuration validated successfully');

    // Initialize PostgreSQL database service
    const databaseService = new DatabaseService();

    // Initialize services
    const alchemyService = new AlchemyService(databaseService);
    const openSeaService = new OpenSeaService();
    const ensMetadataService = new ENSMetadataService();

    const bidsProcessingService = new BidsProcessingService(
      databaseService,
      alchemyService
    );
    const twitterService = new TwitterService();
    const newTweetFormatter = new NewTweetFormatter(
      databaseService,
      alchemyService,
      openSeaService,
      ensMetadataService
    );
    const rateLimitService = new RateLimitService(databaseService);
    const ethIdentityService = new ENSWorkerService();
    const worldTimeService = new WorldTimeService();
    const siweService = new SiweService(databaseService);
    const quickNodeSalesService = new QuickNodeSalesService(
      databaseService,
      openSeaService,
      ensMetadataService,
      alchemyService
    );
    const quickNodeRegistrationService = new QuickNodeRegistrationService(
      databaseService,
      ensMetadataService,
      alchemyService,
      openSeaService
    );
    const quickNodeRenewalService = new QuickNodeRenewalService(
      databaseService,
      ensMetadataService,
      alchemyService,
      openSeaService
    );
    const autoTweetService = new AutoTweetService(
      newTweetFormatter,
      twitterService,
      rateLimitService,
      databaseService,
      worldTimeService,
      alchemyService
    );
    const schedulerService = new SchedulerService(
      bidsProcessingService,
      autoTweetService,
      databaseService
    );

    // Initialize GrailsApiService — sole bid ingestion source.
    // Defaults to production URL when GRAILS_API_URL is unset.
    // Set GRAILS_API_URL='' (empty string) to explicitly disable bid ingestion.
    const grailsUrlEnv = process.env.GRAILS_API_URL;
    const grailsExplicitlyDisabled = grailsUrlEnv === '';
    let grailsApiService: GrailsApiService | null = null;

    if (grailsExplicitlyDisabled) {
      logger.warn(
        '⚠️  Grails API Service DISABLED (GRAILS_API_URL is empty) — NO BID INGESTION will occur'
      );
    } else {
      grailsApiService = new GrailsApiService(databaseService);
      schedulerService.setGrailsApiService(grailsApiService);
      const sourceLabel = grailsUrlEnv ? 'env' : 'default';
      logger.info(`🍷 Grails API Service enabled (URL from ${sourceLabel})`);
    }

    // Phase 3.4: Initialize AI Reply Service for automated contextual replies
    const { OpenAIService } = await import('./services/openaiService');
    const { DataProcessingService } = await import(
      './services/dataProcessingService'
    );
    const { AIReplyService } = await import('./services/aiReplyService');

    const openaiService = new OpenAIService();
    const dataProcessingService = new DataProcessingService();
    const aiReplyService = new AIReplyService(
      openaiService,
      databaseService,
      twitterService,
      dataProcessingService,
      alchemyService,
      ethIdentityService
    );

    logger.info('AI Reply Service initialized');

    // Initialize database event service for real-time processing (with AI Reply Service)
    const databaseEventService = new DatabaseEventService(
      autoTweetService,
      databaseService,
      process.env.POSTGRES_URL || process.env.DATABASE_URL!,
      aiReplyService // Phase 3.4: Pass AI Reply Service
    );

    // Phase 8: Initialize Weekly Summary feature (data aggregator + orchestrator).
    // Injected into scheduler BEFORE initializeFromDatabase() so the cron jobs
    // have the service available the moment they're registered.
    const { WeeklySummaryDataService } = await import(
      './services/weeklySummaryDataService'
    );
    const { WeeklySummaryService } = await import(
      './services/weeklySummaryService'
    );
    const weeklySummaryDataService = new WeeklySummaryDataService(
      databaseService,
      alchemyService,
      twitterService,
      ethIdentityService
    );
    const weeklySummaryService = new WeeklySummaryService(
      databaseService,
      weeklySummaryDataService,
      openaiService,
      twitterService
    );
    schedulerService.setWeeklySummaryService(weeklySummaryService);
    logger.info(
      '📰 Weekly Summary Service initialized + injected into scheduler'
    );

    // Initialize database
    await databaseService.initialize();
    logger.info('Database initialized successfully');

    // Initialize scheduler state from database (don't auto-start)
    await schedulerService.initializeFromDatabase();
    logger.info('Scheduler initialized (use dashboard to start if needed)');

    // Initialize Express app
    const app = express();

    // Trust proxy - critical for Cloudflare
    // This tells Express to trust X-Forwarded-Proto and other headers
    app.set('trust proxy', true); // Trust all proxies (needed for Cloudflare)
    app.enable('trust proxy'); // Alternative way to ensure it's enabled

    // Make services available to controllers
    app.locals.databaseService = databaseService;
    app.locals.ethIdentityService = ethIdentityService;
    app.locals.weeklySummaryService = weeklySummaryService;

    // Middleware to detect HTTPS from Cloudflare headers
    app.use((req, res, next) => {
      // Cloudflare sets these headers
      const cfVisitor = req.headers['cf-visitor'] as string;
      const xForwardedProto = req.headers['x-forwarded-proto'];

      // Check if request came through HTTPS via Cloudflare
      if (
        xForwardedProto === 'https' ||
        (cfVisitor && cfVisitor.includes('"scheme":"https"'))
      ) {
        // Force Express to treat this as secure
        Object.defineProperty(req, 'secure', {
          get: () => true,
        });
      }

      next();
    });

    // Machine-to-machine deliveries use raw bodies and HMAC authentication.
    const marketWebhookPaths = new Set([
      '/webhook/salesv2', '/webhook/quicknode-registrations', '/webhook/quicknode-renewals',
    ]);
    const isMarketWebhook = (req: express.Request) =>
      req.method === 'POST' && marketWebhookPaths.has(req.path.toLowerCase().replace(/\/$/, ''));
    const parseJson = express.json();
    app.use((req, res, next) => isMarketWebhook(req) ? next() : parseJson(req, res, next));
    app.use(
      express.static(path.join(__dirname, '../public'), {
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.js') || filePath.endsWith('.css')) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      })
    );

    // Session configuration for SIWE authentication using PostgreSQL
    const PgSession = pgSession(session);
    const pgSessionStore = new PgSession({
      pool: databaseService.pgPool, // Reuse our existing connection pool
      tableName: 'session', // Standard express-session table
      createTableIfMissing: true,
    });

    // Detect if we should use secure cookies
    // In production: only if actually using HTTPS (not just NODE_ENV=production)
    // This handles localhost testing with production flag
    const useSecureCookies =
      config.nodeEnv === 'production' &&
      !config.siwe.domain.includes('localhost');

    logger.info(
      `Session config: secure=${useSecureCookies}, sameSite=${useSecureCookies ? 'none' : 'lax'}, env=${config.nodeEnv}, domain=${config.siwe.domain}`
    );

    const dashboardSession = session({
      store: pgSessionStore,
      secret: config.siwe.sessionSecret,
      resave: false,
      saveUninitialized: false, // The nonce request starts the wallet session.
      cookie: {
        secure: useSecureCookies,
        httpOnly: true,
        sameSite: useSecureCookies ? 'none' : 'lax', // 'none' only with secure
        maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
        // Don't set domain - let Express handle it automatically
        path: '/',
      },
      name: 'ens-bot-session',
    });
    app.use((req, res, next) => isMarketWebhook(req) ? next() : dashboardSession(req, res, next));

    // Security headers
    app.use(
      helmet({
        contentSecurityPolicy: {
          directives: {
            defaultSrc: ["'self'"],
            styleSrc: ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net'],
            scriptSrc: [
              "'self'",
              "'unsafe-inline'",
              'https://cdn.ethers.io',
              'https://unpkg.com',
            ],
            imgSrc: ["'self'", 'data:', 'https:', 'http:'],
            connectSrc: ["'self'"],
            fontSrc: ["'self'", 'https://cdn.jsdelivr.net'],
          },
        },
        hsts: {
          maxAge: 31536000,
          includeSubDomains: true,
        },
      })
    );

    // CORS configuration
    app.use(
      cors({
        origin: function (origin, callback) {
          // Allow requests with no origin (like mobile apps or curl)
          if (!origin) return callback(null, true);

          // In production, only allow specific origins
          if (
            config.nodeEnv === 'production' &&
            !origin.includes('localhost')
          ) {
            const allowedOrigins = [
              `https://${config.siwe.domain}`,
              `http://${config.siwe.domain}`,
              // Also allow the domain with www
              `https://www.${config.siwe.domain}`,
              `http://www.${config.siwe.domain}`,
            ];

            if (allowedOrigins.includes(origin)) {
              callback(null, true);
            } else {
              logger.warn(
                `CORS blocked request from origin: ${origin} (allowed: ${allowedOrigins.join(', ')}). Check SIWE_DOMAIN env var if this origin should be allowed.`
              );
              callback(new Error('Not allowed by CORS'));
            }
          } else {
            // In development or localhost, allow
            callback(null, true);
          }
        },
        credentials: true,
        optionsSuccessStatus: 200,
      })
    );

    // Create auth middleware instances
    const requireAuth = createAuthMiddleware(siweService);
    const optionalAuth = createOptionalAuthMiddleware(siweService);
    const authRateLimiter = createAuthRateLimiter();

    // Basic health check endpoint
    app.get('/health', (req, res) => {
      res.json({
        status: 'healthy',
        timestamp: new Date().toISOString(),
        environment: config.nodeEnv,
        contracts: config.contracts.length,
        contractAddresses: config.contracts,
      });
    });

    // SIWE Authentication Routes
    app.use('/api/siwe', (_req, res, next) => {
      res.set('Cache-Control', 'no-store');
      next();
    });

    // Generate nonce for SIWE message (no rate limit - only verify needs it)
    app.get('/api/siwe/nonce', (req, res) => {
      try {
        const { address } = req.query;
        if (address !== undefined && (typeof address !== 'string' || !isAddress(address))) {
          return res.status(400).json({ error: 'Invalid Ethereum address' });
        }
        const nonce = generateNonce();
        req.session.nonce = nonce;

        // Debug logging
        logger.info(
          `Session debug - ID: ${req.sessionID}, Cookie sent: ${!!req.headers.cookie}, Secure: ${req.secure}, Proto: ${req.headers['x-forwarded-proto']}, CF: ${req.headers['cf-visitor'] ? 'yes' : 'no'}`
        );

        // Explicitly save session to ensure nonce is persisted
        req.session.save((err) => {
          if (err) {
            logger.error('Failed to save session with nonce:', err);
            return res.status(500).json({ error: 'Failed to save session' });
          }
          res.json({ nonce, address: address ? getAddress(address) : undefined });
          logger.info('Generated SIWE nonce'); // Removed sensitive data
        });
      } catch (error: any) {
        logger.error('Error generating SIWE nonce:', error.message);
        res.status(500).json({ error: 'Failed to generate nonce' });
      }
    });

    // Verify SIWE signature and create session
    app.post('/api/siwe/verify', authRateLimiter, async (req, res) => {
      try {
        const { message, signature } = req.body;
        const nonce = req.session.nonce;

        // Debug logging
        logger.info(
          `Verify debug - Session ID: ${req.sessionID}, Has nonce: ${!!nonce}, Cookie sent: ${!!req.headers.cookie}`
        );

        if (!message || !signature) {
          return res
            .status(400)
            .json({ error: 'Message and signature required' });
        }

        if (!nonce) {
          logger.warn(
            `No nonce in session. Session data: ${JSON.stringify(req.session)}`
          );
          return res
            .status(400)
            .json({ error: 'Nonce not found. Please generate a new nonce.' });
        }

        // Verify SIWE signature
        const result = await siweService.verifyMessage(
          message,
          signature,
          nonce
        );

        if (!result.success || !result.address) {
          return res
            .status(401)
            .json({ error: result.error || 'Invalid signature' });
        }

        // Check whitelist
        if (!siweService.isWhitelisted(result.address)) {
          logger.warn('SIWE login attempt by non-whitelisted address'); // Removed address
          return res
            .status(403)
            .json({ error: 'Address not authorized for admin access' });
        }

        // Create session
        const sessionId = await siweService.createSession(result.address);
        req.session.siweSessionId = sessionId;
        req.session.address = result.address;

        // Clear nonce
        delete req.session.nonce;

        res.json({
          success: true,
          address: result.address,
          message: 'Successfully authenticated',
        });

        logger.info('✅ SIWE authentication successful'); // Removed address
      } catch (error: any) {
        logger.error('Error verifying SIWE signature:', error.message);
        res.status(500).json({ error: 'Authentication failed' });
      }
    });

    // Get current session info
    app.get('/api/siwe/me', async (req, res) => {
      try {
        const sessionId = req.session.siweSessionId;

        if (!sessionId) {
          return res.json({ authenticated: false });
        }

        const isValid = await siweService.validateSession(sessionId);
        if (!isValid || !req.session.address || !siweService.isWhitelisted(req.session.address)) {
          // Clear invalid session
          req.session.destroy((err) => {
            if (err) logger.error('Error destroying session:', err);
          });
          return res.json({ authenticated: false });
        }

        res.json({
          authenticated: true,
          address: req.session.address,
          sessionId: sessionId,
        });
      } catch (error: any) {
        logger.error('Error checking SIWE session:', error.message);
        res.status(500).json({ error: 'Session check failed' });
      }
    });

    // Logout endpoint
    app.post('/api/siwe/logout', async (req, res) => {
      try {
        const sessionId = req.session.siweSessionId;

        if (sessionId) {
          await siweService.deleteSession(sessionId);
          logger.info('🚪 SIWE session logged out'); // Removed sessionId
        }

        req.session.destroy((err) => {
          if (err) {
            logger.error('Error destroying session:', err);
            return res.status(500).json({ error: 'Logout failed' });
          }

          res.json({ success: true, message: 'Logged out successfully' });
        });
      } catch (error: any) {
        logger.error('Error during SIWE logout:', error.message);
        res.status(500).json({ error: 'Logout failed' });
      }
    });

    // Get contract configuration
    app.get('/api/contracts', (req, res) => {
      res.json({
        success: true,
        contracts: MONITORED_CONTRACTS,
      });
    });

    // Test Alchemy ETH price endpoint
    app.get('/api/test-alchemy-price', requireAuth, async (req, res) => {
      try {
        const startTime = Date.now();
        const ethPrice = await alchemyService.getETHPriceUSD();
        const fetchTime = Date.now() - startTime;

        res.json({
          success: true,
          message: 'Alchemy ETH price fetched successfully',
          data: {
            ethPriceUsd: ethPrice,
            fetchTimeMs: fetchTime,
            timestamp: new Date().toISOString(),
          },
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          message: 'Error fetching ETH price from Alchemy',
          error: error.message,
        });
      }
    });

    // AI Reply Preview Endpoint
    app.get('/api/ai-reply-preview', requireAuth, async (req, res) => {
      try {
        // For sale/registration/bid: pass `id` (numeric).
        // For renewal: pass `txHash` (string) instead of `id` — renewals are tx-keyed.
        const { type, id, txHash } = req.query;

        // Validate inputs
        if (!type) {
          return res.status(400).json({
            success: false,
            error: 'Missing required parameter: type',
          });
        }

        if (
          type !== 'sale' &&
          type !== 'registration' &&
          type !== 'bid' &&
          type !== 'renewal'
        ) {
          return res.status(400).json({
            success: false,
            error:
              'Invalid type. Must be "sale", "registration", "bid", or "renewal"',
          });
        }

        if (type === 'renewal') {
          if (
            !txHash ||
            typeof txHash !== 'string' ||
            !txHash.startsWith('0x')
          ) {
            return res.status(400).json({
              success: false,
              error:
                'For type=renewal, "txHash" query param is required (must start with 0x)',
            });
          }
        } else {
          if (!id) {
            return res.status(400).json({
              success: false,
              error: 'Missing required parameter: id',
            });
          }
        }

        const transactionId =
          type !== 'renewal' ? parseInt(id as string, 10) : 0;
        if (type !== 'renewal' && isNaN(transactionId)) {
          return res.status(400).json({
            success: false,
            error: 'Invalid id. Must be a number',
          });
        }

        const recordKey =
          type === 'renewal' ? (txHash as string) : transactionId;
        logger.info(`🔍 AI Reply Preview requested: ${type} ${recordKey}`);

        // Step 1: Fetch transaction(s) from database. Renewals fetch all rows for the tx
        // and the array is the unit-of-work.
        logger.debug('   Fetching transaction from database...');
        let renewals: ENSRenewal[] = [];
        const transaction =
          type === 'sale'
            ? await databaseService.getSaleById(transactionId)
            : type === 'registration'
              ? await databaseService.getRegistrationById(transactionId)
              : type === 'bid'
                ? await databaseService.getBidById(transactionId)
                : null;

        if (type === 'renewal') {
          renewals = await databaseService.getRenewalsByTxHash(
            txHash as string
          );
          if (renewals.length === 0) {
            return res.status(404).json({
              success: false,
              error: `No renewal rows found for tx ${(txHash as string).slice(0, 12)}…`,
            });
          }
          // Sort by per-name cost desc — matches the format used downstream
          renewals.sort(
            (a, b) =>
              parseFloat(b.costEth || '0') - parseFloat(a.costEth || '0')
          );
        } else if (!transaction) {
          return res.status(404).json({
            success: false,
            error: `${type} with id ${transactionId} not found`,
          });
        }

        // Step 2: Type-safe access to transaction properties
        const isSale = type === 'sale';
        const isRegistration = type === 'registration';
        const isBid = type === 'bid';
        const isRenewal = type === 'renewal';

        const sale = isSale ? (transaction as ProcessedSale) : null;
        const registration = isRegistration
          ? (transaction as ENSRegistration)
          : null;
        const bid = isBid ? (transaction as ENSBid) : null;

        const tokenName = isRenewal
          ? renewals[0].fullName // Top-by-cost name (representative)
          : isSale
            ? sale!.nftName || 'Unknown'
            : isRegistration
              ? registration!.fullName
              : bid!.ensName || 'Unknown';
        logger.debug(
          `   Found transaction: ${tokenName}${isRenewal ? ` (+ ${renewals.length - 1} more in tx)` : ''}`
        );

        // Step 3: Prepare event data for context building
        const eventData = isRenewal
          ? (() => {
              const sample = renewals[0];
              const totalEth = renewals.reduce(
                (sum, r) => sum + parseFloat(r.costEth || '0'),
                0
              );
              const totalUsd = renewals.reduce(
                (sum, r) => sum + parseFloat(r.costUsd || '0'),
                0
              );
              const topNames = renewals
                .slice(0, 3)
                .map((r) => ({
                  name: r.fullName,
                  costEth: parseFloat(r.costEth || '0'),
                }));
              const allNames = renewals.map((r) => r.fullName);
              const recipientAddress =
                sample.ownerAddress &&
                sample.ownerAddress.toLowerCase() !==
                  sample.renewerAddress.toLowerCase()
                  ? sample.ownerAddress
                  : undefined;
              return {
                type: 'renewal' as const,
                tokenName,
                price: totalEth,
                priceUsd: totalUsd,
                currency: 'ETH',
                timestamp: new Date(sample.blockTimestamp).getTime() / 1000,
                buyerAddress: sample.renewerAddress,
                sellerAddress: undefined as string | undefined,
                recipientAddress,
                txHash: sample.transactionHash,
                renewalContext: {
                  nameCount: renewals.length,
                  topNames,
                  allNames,
                },
              };
            })()
          : {
              type: type as 'sale' | 'registration' | 'bid',
              tokenName,
              price: parseFloat(
                isSale
                  ? sale!.priceAmount
                  : isRegistration
                    ? registration!.costEth || '0'
                    : bid!.priceDecimal
              ),
              priceUsd: parseFloat(
                isSale
                  ? sale!.priceUsd || '0'
                  : isRegistration
                    ? registration!.costUsd || '0'
                    : bid!.priceUsd || '0'
              ),
              currency: isSale
                ? sale!.currencySymbol || 'ETH'
                : isBid
                  ? bid!.currencySymbol || 'ETH'
                  : 'ETH',
              timestamp: isBid
                ? new Date(bid!.createdAtApi).getTime() / 1000
                : new Date((sale || registration)!.blockTimestamp).getTime() /
                  1000,
              buyerAddress: isSale
                ? sale!.buyerAddress
                : isRegistration
                  ? registration!.executorAddress || registration!.ownerAddress
                  : bid!.makerAddress,
              sellerAddress: isSale ? sale!.sellerAddress : undefined,
              recipientAddress:
                isRegistration &&
                registration!.executorAddress &&
                registration!.executorAddress.toLowerCase() !==
                  registration!.ownerAddress.toLowerCase()
                  ? registration!.ownerAddress
                  : undefined,
              txHash: isBid
                ? undefined
                : (sale || registration)!.transactionHash,
            };

        // Step 3: Fetch activity data from Grails API
        const { GrailsApiService } = await import(
          './services/grailsApiService'
        );

        logger.debug('   Fetching token activity from Grails API...');
        const tokenResult = await GrailsApiService.getNameActivity(
          eventData.tokenName,
          { limit: 50, maxPages: 10 }
        );

        logger.debug('   Fetching buyer activity from Grails API...');
        const buyerResult = await GrailsApiService.getAddressActivity(
          eventData.buyerAddress,
          { limit: 50, maxPages: 50 }
        );

        let sellerResult: {
          activities: TokenActivity[];
          incomplete: boolean;
          pagesFetched: number;
        } | null = null;
        if (eventData.sellerAddress) {
          logger.debug('   Fetching seller activity from Grails API...');
          sellerResult = await GrailsApiService.getAddressActivity(
            eventData.sellerAddress,
            { limit: 50, maxPages: 50 }
          );
        }

        // Fetch holdings from Grails
        const buyerHoldings = await GrailsApiService.getENSHoldings(
          eventData.buyerAddress,
          { limit: 50, maxPages: 20 }
        );
        const sellerHoldings = eventData.sellerAddress
          ? await GrailsApiService.getENSHoldings(eventData.sellerAddress, {
              limit: 50,
              maxPages: 20,
            })
          : null;

        // Step 4: Build LLM context using DataProcessingService
        logger.debug('   Building LLM context...');
        const { dataProcessingService } = await import(
          './services/dataProcessingService'
        );
        const ensWorkerService = new ENSWorkerService();
        const llmContext = await dataProcessingService.buildLLMContext(
          eventData,
          tokenResult.activities,
          buyerResult.activities,
          sellerResult?.activities || null,
          ensWorkerService,
          {
            tokenDataIncomplete: tokenResult.incomplete || false,
            buyerDataIncomplete: buyerResult.incomplete || false,
            sellerDataIncomplete: sellerResult?.incomplete || false,
            tokenDataUnavailable: false,
            buyerDataUnavailable: false,
            sellerDataUnavailable: false,
          },
          {
            buyerHoldings: buyerHoldings || null,
            sellerHoldings: sellerHoldings || null,
          }
        );

        logger.info(`✅ AI Reply Preview generated for ${type} ${recordKey}`);

        // Step 5: Return preview JSON. Renewals don't have a single id (they're tx-keyed),
        // so we return the tx_hash + nameCount in the transaction summary.
        res.json({
          success: true,
          preview: {
            transaction: isRenewal
              ? {
                  id: null,
                  type: 'renewal',
                  txHash: eventData.txHash,
                  tokenName: eventData.tokenName,
                  nameCount: renewals.length,
                  totalPrice: eventData.price,
                  totalPriceUsd: eventData.priceUsd,
                  blockTimestamp: renewals[0].blockTimestamp,
                }
              : {
                  id: transaction!.id,
                  type: type,
                  tokenName: eventData.tokenName,
                  price: eventData.price,
                  priceUsd: eventData.priceUsd,
                  txHash: eventData.txHash,
                  blockTimestamp: isBid
                    ? bid!.createdAtApi
                    : (sale || registration)!.blockTimestamp,
                },
            dataFetched: {
              tokenActivities: tokenResult.activities.length,
              buyerActivities: buyerResult.activities.length,
              sellerActivities: sellerResult?.activities.length || 0,
            },
            llmContext: llmContext,
          },
        });
      } catch (error: any) {
        logger.error('❌ AI Reply Preview error:', error.message);
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    // In-memory tracking for background AI reply generation tasks.
    // Prevents Railway proxy timeouts by returning immediately and letting the dashboard poll.
    const aiGenerationTasks = new Map<
      string,
      {
        status: 'generating' | 'completed' | 'failed';
        startedAt: number;
        replyId?: number;
        error?: string;
      }
    >();

    const AI_TASK_TTL = 30 * 60 * 1000; // clean up finished tasks after 30 min
    function cleanupStaleTasks() {
      const now = Date.now();
      for (const [key, task] of aiGenerationTasks) {
        if (
          task.status !== 'generating' &&
          now - task.startedAt > AI_TASK_TTL
        ) {
          aiGenerationTasks.delete(key);
        }
      }
    }

    function formatAIReplyPayload(reply: any) {
      return {
        id: reply.id,
        text: reply.replyText,
        tokens: {
          prompt: reply.promptTokens,
          completion: reply.completionTokens,
          total: reply.totalTokens,
        },
        modelUsed: reply.modelUsed,
        status: reply.status,
        createdAt: reply.createdAt,
        nameResearchId: reply.nameResearchId || null,
        nameResearch: reply.nameResearch || '',
      };
    }

    function normalizeEnsNameForResearch(name: string): string {
      const trimmedName = name.trim();
      return trimmedName.toLowerCase().endsWith('.eth')
        ? trimmedName
        : `${trimmedName}.eth`;
    }

    async function resolveAIReplyResearchName(
      type: string,
      transactionId: number,
      txHash?: string
    ): Promise<string | null> {
      if (type === 'sale') {
        const sale = await databaseService.getSaleById(transactionId);
        return sale?.nftName ? normalizeEnsNameForResearch(sale.nftName) : null;
      }

      if (type === 'registration') {
        const registration =
          await databaseService.getRegistrationById(transactionId);
        return registration?.fullName
          ? normalizeEnsNameForResearch(registration.fullName)
          : null;
      }

      if (type === 'bid') {
        const bid = await databaseService.getBidById(transactionId);
        return bid?.ensName ? normalizeEnsNameForResearch(bid.ensName) : null;
      }

      if (type === 'renewal' && txHash) {
        const renewals = await databaseService.getRenewalsByTxHash(txHash);
        if (renewals.length === 0) return null;

        renewals.sort(
          (a, b) => parseFloat(b.costEth || '0') - parseFloat(a.costEth || '0')
        );
        return renewals[0].fullName
          ? normalizeEnsNameForResearch(renewals[0].fullName)
          : null;
      }

      return null;
    }

    app.get('/api/ai-reply-name-research', requireAuth, async (req, res) => {
      try {
        const { type, id, txHash } = req.query;

        if (!type || typeof type !== 'string') {
          return res
            .status(400)
            .json({ success: false, error: 'Missing type query param' });
        }

        if (
          type !== 'sale' &&
          type !== 'registration' &&
          type !== 'bid' &&
          type !== 'renewal'
        ) {
          return res.status(400).json({
            success: false,
            error:
              'Invalid type. Must be "sale", "registration", "bid", or "renewal"',
          });
        }

        const isRenewal = type === 'renewal';
        if (isRenewal) {
          if (
            !txHash ||
            typeof txHash !== 'string' ||
            !txHash.startsWith('0x')
          ) {
            return res
              .status(400)
              .json({
                success: false,
                error: 'For type=renewal, "txHash" query param is required',
              });
          }
        } else if (!id) {
          return res
            .status(400)
            .json({ success: false, error: 'Missing id query param' });
        }

        const transactionId = !isRenewal ? parseInt(id as string, 10) : 0;
        if (!isRenewal && isNaN(transactionId)) {
          return res.status(400).json({ success: false, error: 'Invalid id' });
        }

        const ensName = await resolveAIReplyResearchName(
          type,
          transactionId,
          txHash as string | undefined
        );
        if (!ensName) {
          return res
            .status(404)
            .json({
              success: false,
              error: 'Could not resolve ENS name for selected item',
            });
        }

        const research = await databaseService.getNameResearch(ensName);

        return res.json({
          success: true,
          ensName,
          research: research
            ? {
                id: research.id,
                text: research.researchText,
                researchedAt: research.researchedAt,
                updatedAt: research.updatedAt,
                source: research.source,
              }
            : null,
        });
      } catch (error: any) {
        logger.error('❌ AI Reply name research preview error:', error.message);
        res.status(500).json({ success: false, error: error.message });
      }
    });

    // AI Reply Generation Endpoint — fires off generation in the background.
    // For sale/registration/bid: pass `id` (numeric).
    // For renewal: pass `txHash` (string) instead of `id` — renewals are tx-keyed.
    app.post('/api/ai-reply-generate', requireAuth, async (req, res) => {
      try {
        const {
          type,
          id,
          txHash,
          forceRegenerate,
          redoNameResearch,
          forceNameResearch,
        } = req.body;
        const shouldRedoNameResearch = Boolean(
          redoNameResearch || forceNameResearch
        );

        // Validate inputs
        if (!type) {
          return res.status(400).json({
            success: false,
            error: 'Missing required parameter: type',
          });
        }

        if (
          type !== 'sale' &&
          type !== 'registration' &&
          type !== 'bid' &&
          type !== 'renewal'
        ) {
          return res.status(400).json({
            success: false,
            error:
              'Invalid type. Must be "sale", "registration", "bid", or "renewal"',
          });
        }

        const isRenewal = type === 'renewal';
        if (isRenewal) {
          if (
            !txHash ||
            typeof txHash !== 'string' ||
            !txHash.startsWith('0x')
          ) {
            return res.status(400).json({
              success: false,
              error:
                'For type=renewal, "txHash" body field is required (must start with 0x)',
            });
          }
        } else {
          if (!id) {
            return res.status(400).json({
              success: false,
              error: 'Missing required parameter: id',
            });
          }
        }

        const transactionId = !isRenewal ? parseInt(id as string, 10) : 0;
        if (!isRenewal && isNaN(transactionId)) {
          return res.status(400).json({
            success: false,
            error: 'Invalid id. Must be a number',
          });
        }

        const recordKey: number | string = isRenewal
          ? (txHash as string)
          : transactionId;
        const taskKey = `${type}-${recordKey}`;
        logger.info(
          `🤖 AI Reply Generation requested: ${type} ${recordKey}` +
            `${forceRegenerate ? ' (regenerate)' : ''}` +
            `${shouldRedoNameResearch ? ' (redo name research)' : ''}`
        );

        // Check if AI replies are enabled
        const aiEnabled = await databaseService.isAIRepliesEnabled();
        if (!aiEnabled) {
          return res.status(403).json({
            success: false,
            error:
              'AI replies are currently disabled. Enable them in admin settings.',
          });
        }

        // Check if reply already exists
        const existingReply =
          type === 'sale'
            ? await databaseService.getAIReplyBySaleId(transactionId)
            : type === 'registration'
              ? await databaseService.getAIReplyByRegistrationId(transactionId)
              : type === 'bid'
                ? await databaseService.getAIReplyByBidId(transactionId)
                : await databaseService.getAIReplyByRenewalTxHash(
                    txHash as string
                  );

        if (existingReply && !forceRegenerate) {
          logger.info(`   Reply already exists (ID: ${existingReply.id})`);
          return res.json({
            success: true,
            alreadyExists: true,
            message:
              'Reply already exists. Set forceRegenerate=true to generate a new one.',
            reply: formatAIReplyPayload(existingReply),
          });
        }

        // If forceRegenerate, delete existing reply so the new one is the only row
        if (forceRegenerate && existingReply) {
          logger.info(
            `   Deleting existing reply (ID: ${existingReply.id}, status: ${existingReply.status}) before regenerating...`
          );
          await databaseService.pgPool.query(
            'DELETE FROM ai_replies WHERE id = $1',
            [existingReply.id]
          );
        }

        // Prevent duplicate background tasks
        const existingTask = aiGenerationTasks.get(taskKey);
        if (existingTask && existingTask.status === 'generating') {
          logger.info(`   Generation already in progress for ${taskKey}`);
          return res.json({
            success: true,
            status: 'generating',
            message:
              'Generation already in progress. Poll /api/ai-reply-status for updates.',
          });
        }

        // Mark task as generating
        aiGenerationTasks.set(taskKey, {
          status: 'generating',
          startedAt: Date.now(),
        });
        cleanupStaleTasks();

        // Fire off generation in the background (do NOT await)
        const { AIReplyService: AIReplySvc } = await import(
          './services/aiReplyService'
        );
        const { dataProcessingService: dps } = await import(
          './services/dataProcessingService'
        );
        const bgOpenaiService = new OpenAIService();
        const bgEnsWorkerService = new ENSWorkerService();

        const bgAiReplyService = new AIReplySvc(
          bgOpenaiService,
          databaseService,
          twitterService,
          dps,
          alchemyService,
          bgEnsWorkerService
        );

        bgAiReplyService
          .generateReply(
            type as 'sale' | 'registration' | 'bid' | 'renewal',
            recordKey,
            { forceNameResearch: shouldRedoNameResearch }
          )
          .then(async (replyId) => {
            aiGenerationTasks.set(taskKey, {
              status: 'completed',
              startedAt: Date.now(),
              replyId,
            });
            logger.info(
              `✅ Background AI generation completed for ${taskKey} → reply ${replyId}`
            );
          })
          .catch((error: any) => {
            aiGenerationTasks.set(taskKey, {
              status: 'failed',
              startedAt: Date.now(),
              error: error.message,
            });
            logger.error(
              `❌ Background AI generation failed for ${taskKey}: ${error.message}`
            );
          });

        // Return immediately — dashboard will poll /api/ai-reply-status
        res.json({
          success: true,
          status: 'generating',
          message:
            'AI reply generation started. Poll /api/ai-reply-status for updates.',
        });
      } catch (error: any) {
        logger.error('❌ AI Reply Generation error:', error.message);
        logger.error(error.stack);
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    // AI Reply Status Endpoint — dashboard polls this while generation runs in background.
    // For sale/registration/bid: pass `id` (numeric).
    // For renewal: pass `txHash` (string) instead of `id`.
    app.get('/api/ai-reply-status', requireAuth, async (req, res) => {
      try {
        const { type, id, txHash } = req.query;

        if (!type) {
          return res
            .status(400)
            .json({ success: false, error: 'Missing type query param' });
        }

        const isRenewal = type === 'renewal';
        if (isRenewal) {
          if (
            !txHash ||
            typeof txHash !== 'string' ||
            !txHash.startsWith('0x')
          ) {
            return res
              .status(400)
              .json({
                success: false,
                error: 'For type=renewal, "txHash" query param is required',
              });
          }
        } else if (!id) {
          return res
            .status(400)
            .json({ success: false, error: 'Missing id query param' });
        }

        const transactionId = !isRenewal ? parseInt(id as string, 10) : 0;
        if (!isRenewal && isNaN(transactionId)) {
          return res.status(400).json({ success: false, error: 'Invalid id' });
        }

        const recordKey: number | string = isRenewal
          ? (txHash as string)
          : transactionId;
        const taskKey = `${type}-${recordKey}`;

        // 1. Check in-memory task map first (covers in-progress and recently finished tasks)
        const task = aiGenerationTasks.get(taskKey);

        if (task?.status === 'generating') {
          const elapsed = Math.round((Date.now() - task.startedAt) / 1000);
          return res.json({
            success: true,
            status: 'generating',
            elapsedSeconds: elapsed,
          });
        }

        if (task?.status === 'failed') {
          return res.json({
            success: true,
            status: 'failed',
            error: task.error,
          });
        }

        // 2. If task completed, fetch the specific reply by ID (avoids returning a stale row)
        if (task?.status === 'completed' && task.replyId) {
          const taskReply = await databaseService.getAIReplyById(task.replyId);
          if (taskReply) {
            return res.json({
              success: true,
              status: 'completed',
              reply: formatAIReplyPayload(taskReply),
            });
          }
        }

        // 3. Fallback: check database by transaction ID / tx_hash (covers task map already
        //    cleaned up, or generation that finished between polls)
        const reply =
          type === 'sale'
            ? await databaseService.getAIReplyBySaleId(transactionId)
            : type === 'registration'
              ? await databaseService.getAIReplyByRegistrationId(transactionId)
              : type === 'bid'
                ? await databaseService.getAIReplyByBidId(transactionId)
                : type === 'renewal'
                  ? await databaseService.getAIReplyByRenewalTxHash(
                      txHash as string
                    )
                  : null;

        if (reply) {
          return res.json({
            success: true,
            status: 'completed',
            reply: formatAIReplyPayload(reply),
          });
        }

        // 3. Nothing found — no task running and no reply in DB
        return res.json({ success: true, status: 'idle' });
      } catch (error: any) {
        logger.error('❌ AI Reply Status error:', error.message);
        res.status(500).json({ success: false, error: error.message });
      }
    });

    // AI Reply Post endpoint - manually post a generated AI reply to Twitter
    app.post('/api/ai-reply-post', requireAuth, async (req, res) => {
      try {
        const { replyId } = req.body;

        // Validate input
        if (!replyId) {
          return res.status(400).json({
            success: false,
            error: 'Missing required parameter: replyId',
          });
        }

        const numericReplyId = parseInt(replyId, 10);
        if (isNaN(numericReplyId)) {
          return res.status(400).json({
            success: false,
            error: 'Invalid replyId. Must be a number',
          });
        }

        logger.info(
          `📤 Manual AI Reply Post requested: Reply ID ${numericReplyId}`
        );

        // Step 1: Fetch the reply from database
        const result = await databaseService.pgPool.query(
          'SELECT * FROM ai_replies WHERE id = $1',
          [numericReplyId]
        );

        if (result.rows.length === 0) {
          return res.status(404).json({
            success: false,
            error: `AI reply with ID ${numericReplyId} not found`,
          });
        }

        const reply = result.rows[0];

        // Step 2: Check if already posted
        if (reply.status === 'posted' && reply.reply_tweet_id) {
          return res.status(400).json({
            success: false,
            error: 'This reply has already been posted to Twitter',
            tweetId: reply.reply_tweet_id,
          });
        }

        // Step 3: Validate we have an original tweet ID to reply to
        if (!reply.original_tweet_id) {
          return res.status(400).json({
            success: false,
            error: 'Cannot post reply: original tweet ID is missing',
          });
        }

        // Step 4: Post to Twitter
        logger.debug(
          `   Posting reply to Twitter (in reply to ${reply.original_tweet_id})...`
        );
        const tweetResult = await twitterService.postReply(
          reply.reply_text,
          reply.original_tweet_id
        );

        if (!tweetResult.success || !tweetResult.tweetId) {
          throw new Error(`Failed to post reply: ${tweetResult.error}`);
        }

        logger.info(
          `   ✅ Reply posted to Twitter - ID: ${tweetResult.tweetId}`
        );

        // Step 5: Update database with posted status
        await databaseService.pgPool.query(
          `
          UPDATE ai_replies 
          SET 
            reply_tweet_id = $1,
            status = 'posted',
            posted_at = NOW(),
            error_message = NULL
          WHERE id = $2
        `,
          [tweetResult.tweetId, numericReplyId]
        );

        logger.info(
          `✅ AI reply posted successfully (Reply ID: ${numericReplyId}, Tweet ID: ${tweetResult.tweetId})`
        );

        // Step 6: Return success response
        res.json({
          success: true,
          message: 'AI reply posted to Twitter successfully',
          tweetId: tweetResult.tweetId,
          replyId: numericReplyId,
        });
      } catch (error: any) {
        logger.error('❌ AI Reply Post error:', error.message);
        logger.error(error.stack);
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.get('/api/stats', requireAuth, async (req, res) => {
      try {
        const dbStats = await databaseService.getStats();
        const recentSales = await databaseService.getRecentSales(10);
        res.json({
          success: true,
          data: { database: dbStats, recentSales },
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.get('/api/unposted-sales', requireAuth, async (req, res) => {
      try {
        const limit = parseInt(req.query.limit as string) || 500; // Increased for testing
        const recentSales = await databaseService.getRecentSales(limit); // Changed to get ALL sales
        res.json({
          success: true,
          data: recentSales,
          count: recentSales.length,
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.get('/api/unposted-registrations', requireAuth, async (req, res) => {
      try {
        const limit = parseInt(req.query.limit as string) || 500; // Increased for testing
        const recentRegistrations =
          await databaseService.getRecentRegistrations(limit); // Changed to get ALL registrations
        res.json({
          success: true,
          data: recentRegistrations,
          count: recentRegistrations.length,
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    // Unposted renewals — grouped by tx_hash (one entry per tx with all names rolled up).
    // Renewals are tweeted per-tx, so this view matches what the bot will actually post about.
    app.get('/api/unposted-renewals', requireAuth, async (req, res) => {
      try {
        const limit = parseInt(req.query.limit as string) || 100;
        // Use the broader 24h window for the dashboard view so the user can see anything queued
        // that was missed by the auto-post window.
        const maxAgeHours = parseInt(req.query.maxAgeHours as string) || 24;

        const txHashes = await databaseService.getUnpostedRenewalTxHashes(
          limit,
          maxAgeHours
        );
        // Fan out to fetch all rows per tx, then aggregate.
        const txGroups = await Promise.all(
          txHashes.map(async (txHash) => {
            const rows = await databaseService.getRenewalsByTxHash(txHash);
            const totalEth = rows.reduce(
              (sum, r) => sum + parseFloat(r.costEth || '0'),
              0
            );
            const totalUsd = rows.reduce(
              (sum, r) => sum + parseFloat(r.costUsd || '0'),
              0
            );
            const sorted = [...rows].sort(
              (a, b) =>
                parseFloat(b.costEth || '0') - parseFloat(a.costEth || '0')
            );
            return {
              txHash,
              renewerAddress: rows[0]?.renewerAddress,
              blockNumber: rows[0]?.blockNumber,
              blockTimestamp: rows[0]?.blockTimestamp,
              nameCount: rows.length,
              totalCostEth: totalEth.toFixed(8),
              totalCostUsd: totalUsd > 0 ? totalUsd.toFixed(2) : null,
              names: sorted.map((r) => ({
                ensName: r.ensName,
                fullName: r.fullName,
                costEth: r.costEth,
                costUsd: r.costUsd,
                ownerAddress: r.ownerAddress,
              })),
            };
          })
        );

        res.json({
          success: true,
          data: txGroups,
          count: txGroups.length,
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    // Scheduler endpoints
    app.get('/api/scheduler/status', requireAuth, (req, res) => {
      try {
        const status = schedulerService.getStatus();
        res.json({
          success: true,
          data: status,
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.post('/api/scheduler/start', requireAuth, async (req, res) => {
      try {
        await schedulerService.start();
        res.json({
          success: true,
          message: 'Scheduler started',
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.post('/api/scheduler/stop', requireAuth, async (req, res) => {
      try {
        await schedulerService.stop();
        res.json({
          success: true,
          message: 'Scheduler stopped',
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.post('/api/scheduler/force-stop', requireAuth, async (req, res) => {
      try {
        await schedulerService.forceStop();
        res.json({
          success: true,
          message: 'Scheduler force stopped - all activity halted',
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.post('/api/scheduler/reset-errors', requireAuth, (req, res) => {
      try {
        schedulerService.resetErrorCounter();
        res.json({
          success: true,
          message: 'Error counter reset',
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    // Grails API status endpoint
    app.get('/api/grails/status', requireAuth, (req, res) => {
      try {
        if (!grailsApiService) {
          res.json({
            success: true,
            data: {
              enabled: false,
              message:
                'Grails API Service not configured (GRAILS_API_URL not set)',
            },
          });
          return;
        }

        const status = grailsApiService.getStatus();
        res.json({
          success: true,
          data: status,
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    // Initialize API Toggle Service with database
    const apiToggleService = APIToggleService.getInstance();
    await apiToggleService.initialize(databaseService);

    // Admin API Toggle endpoints
    app.post('/api/admin/toggle-twitter', requireAuth, async (req, res) => {
      try {
        const { enabled } = req.body;
        if (typeof enabled !== 'boolean') {
          return res.status(400).json({
            success: false,
            error: 'enabled must be a boolean',
          });
        }

        await apiToggleService.setTwitterEnabled(enabled);

        logger.info(
          `Twitter API ${enabled ? 'enabled' : 'disabled'} via admin toggle`
        );

        const state = apiToggleService.getState();
        res.json({
          success: true,
          twitterEnabled: state.twitterEnabled,
          autoPostingEnabled: state.autoPostingEnabled,
        });
      } catch (error: any) {
        logger.error('Toggle Twitter API error:', error);
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.post('/api/admin/toggle-openai', requireAuth, async (req, res) => {
      try {
        const { enabled } = req.body;
        if (typeof enabled !== 'boolean') {
          return res.status(400).json({
            success: false,
            error: 'enabled must be a boolean',
          });
        }

        await apiToggleService.setOpenAIEnabled(enabled);
        logger.info(
          `OpenAI API ${enabled ? 'enabled' : 'disabled'} via admin toggle`
        );

        const state = apiToggleService.getState();
        res.json({
          success: true,
          openaiEnabled: state.openaiEnabled,
        });
      } catch (error: any) {
        logger.error('Toggle OpenAI API error:', error);
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.post(
      '/api/admin/toggle-auto-posting',
      requireAuth,
      async (req, res) => {
        try {
          const { enabled } = req.body;
          if (typeof enabled !== 'boolean') {
            return res.status(400).json({
              success: false,
              error: 'enabled must be a boolean',
            });
          }

          await apiToggleService.setAutoPostingEnabled(enabled);
          logger.info(
            `Auto-posting ${enabled ? 'enabled' : 'disabled'} via admin toggle`
          );

          const state = apiToggleService.getState();
          res.json({
            success: true,
            autoPostingEnabled: state.autoPostingEnabled,
          });
        } catch (error: any) {
          logger.error('Toggle auto-posting error:', error);
          res.status(500).json({
            success: false,
            error: error.message,
          });
        }
      }
    );

    app.post(
      '/api/admin/toggle-ai-auto-posting',
      requireAuth,
      async (req, res) => {
        try {
          const { enabled } = req.body;
          if (typeof enabled !== 'boolean') {
            return res.status(400).json({
              success: false,
              error: 'enabled must be a boolean',
            });
          }

          await apiToggleService.setAIAutoPostingEnabled(enabled);
          logger.info(
            `AI auto-posting ${enabled ? 'enabled' : 'disabled'} via admin toggle`
          );

          const state = apiToggleService.getState();
          res.json({
            success: true,
            aiAutoPostingEnabled: state.aiAutoPostingEnabled,
          });
        } catch (error: any) {
          logger.error('Toggle AI auto-posting error:', error);
          res.status(500).json({
            success: false,
            error: error.message,
          });
        }
      }
    );

    app.get('/api/admin/toggle-status', requireAuth, (req, res) => {
      const state = apiToggleService.getState();
      res.json({
        success: true,
        ...state,
      });
    });

    // AI Replies endpoints
    app.post('/api/admin/toggle-ai-replies', requireAuth, async (req, res) => {
      try {
        const { enabled } = req.body;
        if (typeof enabled !== 'boolean') {
          return res.status(400).json({
            success: false,
            error: 'Invalid enabled value',
          });
        }

        await databaseService.setAIRepliesEnabled(enabled);

        logger.info(`AI Replies ${enabled ? 'enabled' : 'disabled'}`);
        res.json({
          success: true,
          enabled: enabled,
        });
      } catch (error: any) {
        logger.error('Failed to toggle AI replies:', error.message);
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.get('/api/admin/ai-replies-status', requireAuth, async (req, res) => {
      try {
        const enabled = await databaseService.isAIRepliesEnabled();
        const openaiConfigured = !!(
          process.env.OPENROUTER_API_KEY && process.env.OPENAI_API_KEY
        );

        // Get count of generated replies
        const recentReplies = await databaseService.getRecentAIReplies(1000);
        const generatedCount = recentReplies.length;

        res.json({
          success: true,
          enabled: enabled,
          openaiConfigured: openaiConfigured,
          generatedCount: generatedCount,
        });
      } catch (error: any) {
        logger.error('Failed to get AI replies status:', error.message);
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    // ─────────────────────────────────────────────────────────────────────────
    // Weekly Summary admin endpoints (Phase 8)
    // ─────────────────────────────────────────────────────────────────────────
    // All requireAuth — same SIWE gate as the rest of /api/admin/*. The
    // service is wired into app.locals at startup; we pull from req.app.locals
    // here to match the pattern used by the existing image controller.

    /**
     * GET /api/admin/weekly-summary/status
     * Returns: auto-toggle state, next gen/post run times (Madrid TZ),
     * whether the service was injected into the scheduler, plus last
     * generated_at if there's a pending row. Powers the dashboard status panel.
     */
    app.get(
      '/api/admin/weekly-summary/status',
      requireAuth,
      async (req, res) => {
        try {
          const autoEnabled =
            APIToggleService.getInstance().isWeeklySummaryAutoEnabled();
          const schedulerStatus = schedulerService.getStatus();
          const pending =
            await databaseService.getCurrentPendingWeeklySummary();

          res.json({
            success: true,
            autoEnabled,
            schedulerRunning: schedulerStatus.isRunning,
            weeklySummaryServiceInjected: schedulerStatus.weeklySummaryEnabled,
            nextGenRunTime: schedulerStatus.nextWeeklyGenRunTime,
            nextPostRunTime: schedulerStatus.nextWeeklyPostRunTime,
            pendingExists: !!pending,
            pendingId: pending?.id ?? null,
            pendingGeneratedAt: pending?.generatedAt ?? null,
            pendingWeekStart: pending?.weekStart ?? null,
            pendingWeekEnd: pending?.weekEnd ?? null,
          });
        } catch (error: any) {
          logger.error('Failed to get weekly summary status:', error.message);
          res.status(500).json({ success: false, error: error.message });
        }
      }
    );

    /**
     * GET /api/admin/weekly-summary/pending
     * Returns the current pending summary in full (including the parsed
     * tweets with section tags + char counts) so the dashboard can render
     * a preview pane. Returns 404 if no pending row exists.
     */
    app.get(
      '/api/admin/weekly-summary/pending',
      requireAuth,
      async (req, res) => {
        try {
          const pending =
            await databaseService.getCurrentPendingWeeklySummary();
          if (!pending) {
            return res.status(404).json({
              success: false,
              error: 'No pending weekly summary found',
            });
          }
          res.json({
            success: true,
            summary: {
              id: pending.id,
              weekStart: pending.weekStart,
              weekEnd: pending.weekEnd,
              status: pending.status,
              generatedAt: pending.generatedAt,
              tweets: pending.tweets.map((t) => ({
                section: t.section,
                text: t.text,
                charCount: t.text.length,
                postedTweetId: t.postedTweetId ?? null,
              })),
              modelUsed: pending.modelUsed,
              promptTokens: pending.promptTokens,
              completionTokens: pending.completionTokens,
              costUsd: pending.costUsd,
              errorMessage: pending.errorMessage,
            },
          });
        } catch (error: any) {
          logger.error('Failed to get pending weekly summary:', error.message);
          res.status(500).json({ success: false, error: error.message });
        }
      }
    );

    /**
     * GET /api/admin/weekly-summary/history?limit=12
     * Returns the most recent N summaries (any status) for the history list.
     * Includes per-tweet IDs so the UI can deep-link to twitter.com/i/status/{id}.
     */
    app.get(
      '/api/admin/weekly-summary/history',
      requireAuth,
      async (req, res) => {
        try {
          const rawLimit = parseInt(req.query.limit as string, 10);
          const limit =
            Number.isFinite(rawLimit) && rawLimit > 0 && rawLimit <= 100
              ? rawLimit
              : 12;
          const history =
            await databaseService.getWeeklySummariesHistory(limit);
          res.json({
            success: true,
            summaries: history.map((s) => ({
              id: s.id,
              weekStart: s.weekStart,
              weekEnd: s.weekEnd,
              status: s.status,
              generatedAt: s.generatedAt,
              postedAt: s.postedAt ?? null,
              tweetCount: s.tweets.length,
              postedTweetIds: s.tweets.map((t) => t.postedTweetId ?? null),
              costUsd: s.costUsd,
              errorMessage: s.errorMessage ?? null,
            })),
          });
        } catch (error: any) {
          logger.error('Failed to get weekly summary history:', error.message);
          res.status(500).json({ success: false, error: error.message });
        }
      }
    );

    /**
     * POST /api/admin/weekly-summary/generate
     * Body: { weekStart?: ISO, weekEnd?: ISO } — optional override window;
     *       defaults to trailing 7 days.
     * Triggers the full data-collection + LLM-generation pipeline. Returns
     * the new pending row id. ~1-3 minutes for a typical run (LLM + Twitter
     * API + Grails analytics) — the dashboard should show a spinner.
     */
    app.post(
      '/api/admin/weekly-summary/generate',
      requireAuth,
      async (req, res) => {
        try {
          const svc = req.app.locals.weeklySummaryService;
          if (!svc) {
            return res.status(503).json({
              success: false,
              error: 'WeeklySummaryService is not initialized',
            });
          }
          const { weekStart, weekEnd } = req.body ?? {};
          const start = weekStart ? new Date(weekStart) : undefined;
          const end = weekEnd ? new Date(weekEnd) : undefined;

          // Validate any provided dates parse cleanly.
          if (weekStart && start && Number.isNaN(start.getTime())) {
            return res
              .status(400)
              .json({ success: false, error: 'Invalid weekStart date' });
          }
          if (weekEnd && end && Number.isNaN(end.getTime())) {
            return res
              .status(400)
              .json({ success: false, error: 'Invalid weekEnd date' });
          }

          logger.info(`📰 [admin] Manual weekly summary generation triggered`);
          const id = await svc.generate(start, end);
          res.json({ success: true, id });
        } catch (error: any) {
          logger.error('Failed to generate weekly summary:', error.message);
          res.status(500).json({ success: false, error: error.message });
        }
      }
    );

    /**
     * POST /api/admin/weekly-summary/post
     * Body: { id?: number } — defaults to the current pending summary.
     * Posts the thread. Idempotent: re-runs safely; resumes from where a
     * partial-failure run left off.
     */
    app.post(
      '/api/admin/weekly-summary/post',
      requireAuth,
      async (req, res) => {
        try {
          const svc = req.app.locals.weeklySummaryService;
          if (!svc) {
            return res.status(503).json({
              success: false,
              error: 'WeeklySummaryService is not initialized',
            });
          }

          let id: number | undefined = req.body?.id;
          if (id === undefined) {
            const pending =
              await databaseService.getCurrentPendingWeeklySummary();
            if (!pending) {
              return res.status(404).json({
                success: false,
                error: 'No pending weekly summary to post (and no id provided)',
              });
            }
            id = pending.id;
          }
          if (typeof id !== 'number' || !Number.isFinite(id)) {
            return res
              .status(400)
              .json({ success: false, error: 'Invalid summary id' });
          }

          logger.info(
            `📰 [admin] Manual weekly summary post triggered for id=${id}`
          );
          await svc.post(id);
          res.json({ success: true, id });
        } catch (error: any) {
          logger.error('Failed to post weekly summary:', error.message);
          res.status(500).json({ success: false, error: error.message });
        }
      }
    );

    /**
     * POST /api/admin/weekly-summary/discard
     * Body: { id?: number } — defaults to the current pending summary.
     * Marks the row as 'discarded'. Refuses if status is 'posted' or in-flight.
     */
    app.post(
      '/api/admin/weekly-summary/discard',
      requireAuth,
      async (req, res) => {
        try {
          const svc = req.app.locals.weeklySummaryService;
          if (!svc) {
            return res.status(503).json({
              success: false,
              error: 'WeeklySummaryService is not initialized',
            });
          }

          let id: number | undefined = req.body?.id;
          if (id === undefined) {
            const pending =
              await databaseService.getCurrentPendingWeeklySummary();
            if (!pending) {
              return res.status(404).json({
                success: false,
                error:
                  'No pending weekly summary to discard (and no id provided)',
              });
            }
            id = pending.id;
          }
          if (typeof id !== 'number' || !Number.isFinite(id)) {
            return res
              .status(400)
              .json({ success: false, error: 'Invalid summary id' });
          }

          logger.info(
            `📰 [admin] Manual weekly summary discard triggered for id=${id}`
          );
          await svc.discard(id);
          res.json({ success: true, id });
        } catch (error: any) {
          logger.error('Failed to discard weekly summary:', error.message);
          res.status(500).json({ success: false, error: error.message });
        }
      }
    );

    /**
     * POST /api/admin/toggle-weekly-summary-auto
     * Body: { enabled: boolean }
     * Flips the `weeklySummaryAutoEnabled` toggle. Will refuse to enable if
     * Twitter or OpenAI APIs are disabled (same dependency contract as
     * setAIAutoPostingEnabled).
     */
    app.post(
      '/api/admin/toggle-weekly-summary-auto',
      requireAuth,
      async (req, res) => {
        try {
          const { enabled } = req.body ?? {};
          if (typeof enabled !== 'boolean') {
            return res.status(400).json({
              success: false,
              error: 'enabled must be a boolean',
            });
          }

          await APIToggleService.getInstance().setWeeklySummaryAutoEnabled(
            enabled
          );
          const newState =
            APIToggleService.getInstance().isWeeklySummaryAutoEnabled();
          logger.info(
            `📰 [admin] Weekly summary auto toggle set to ${newState}`
          );

          res.json({ success: true, enabled: newState });
        } catch (error: any) {
          // setWeeklySummaryAutoEnabled throws on dependency violations; surface
          // the message so the UI can display it.
          logger.error('Failed to toggle weekly summary auto:', error.message);
          res.status(400).json({ success: false, error: error.message });
        }
      }
    );

    // Database trigger setup for real-time processing (sales, registrations, bids, AI replies)
    app.post('/api/admin/setup-triggers', requireAuth, async (req, res) => {
      try {
        logger.info(
          '🔧 Setting up all database triggers for real-time processing...'
        );

        // Set up all notification triggers (same as auto-initialization)
        await databaseService.setupSaleNotificationTriggers();
        await databaseService.setupRegistrationNotificationTriggers();
        await databaseService.setupBidNotificationTriggers();
        await databaseService.setupAIReplyNotificationTriggers(); // Phase 3.4

        res.json({
          success: true,
          message: 'All database triggers setup successfully',
          details: {
            salesTrigger: 'new_sale trigger on processed_sales',
            registrationTrigger:
              'new_registration trigger on ens_registrations',
            bidTrigger: 'new_bid trigger on ens_bids',
            aiReplySalesTrigger:
              'posted_sale trigger on processed_sales (Phase 3.4)',
            aiReplyRegistrationsTrigger:
              'posted_registration trigger on ens_registrations (Phase 3.4)',
          },
          timestamp: new Date().toISOString(),
        });
      } catch (error: any) {
        logger.error('Failed to setup database triggers:', error.message);
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.get('/api/admin/check-triggers', requireAuth, async (req, res) => {
      try {
        const isSetup = await databaseService.checkSaleNotificationTriggers();

        res.json({
          success: true,
          triggersSetup: isSetup,
          message: isSetup
            ? 'Triggers are properly configured'
            : 'Triggers need to be set up',
          timestamp: new Date().toISOString(),
        });
      } catch (error: any) {
        logger.error('Failed to check database triggers:', error.message);
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.get('/api/admin/event-service-status', requireAuth, (req, res) => {
      try {
        const status = databaseEventService.getStatus();

        res.json({
          success: true,
          eventService: status,
          timestamp: new Date().toISOString(),
        });
      } catch (error: any) {
        logger.error('Failed to get event service status:', error.message);
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    // Price Tier API endpoints
    app.get('/api/price-tiers', async (req, res) => {
      try {
        // Get all tiers for all transaction types
        const allTiers = await databaseService.getPriceTiers();

        // Group by transaction type
        const tiersByType = {
          sales: allTiers.filter((t) => t.transactionType === 'sales'),
          registrations: allTiers.filter(
            (t) => t.transactionType === 'registrations'
          ),
          bids: allTiers.filter((t) => t.transactionType === 'bids'),
        };

        res.json({ success: true, tiers: tiersByType });
      } catch (error) {
        logger.error('Failed to get price tiers:', error);
        res
          .status(500)
          .json({ success: false, error: 'Failed to get price tiers' });
      }
    });

    app.post('/api/price-tiers/update', async (req, res) => {
      try {
        const { type, tiers } = req.body;

        if (!type || !tiers || !Array.isArray(tiers)) {
          return res
            .status(400)
            .json({ success: false, error: 'Invalid tier data' });
        }

        // Update each tier for the specified transaction type
        for (const tier of tiers) {
          await databaseService.updatePriceTier(
            type,
            tier.level,
            tier.min,
            tier.max
          );
        }

        res.json({
          success: true,
          message: `${type} price tiers updated successfully`,
        });
      } catch (error) {
        logger.error('Failed to update price tiers:', error);
        res
          .status(500)
          .json({ success: false, error: 'Failed to update price tiers' });
      }
    });

    // Auto-post settings endpoints - transaction-specific
    app.get('/api/admin/autopost-settings', requireAuth, async (req, res) => {
      try {
        // Load transaction-specific settings from database
        const salesSettings = {
          enabled:
            ((await databaseService.getSystemState('autopost_sales_enabled')) ||
              'true') === 'true',
          minEthDefault: parseFloat(
            (await databaseService.getSystemState(
              'autopost_sales_min_eth_default'
            )) || '0.1'
          ),
          minEth10kClub: parseFloat(
            (await databaseService.getSystemState(
              'autopost_sales_min_eth_10k'
            )) || '0.5'
          ),
          minEth999Club: parseFloat(
            (await databaseService.getSystemState(
              'autopost_sales_min_eth_999'
            )) || '0.3'
          ),
          maxAgeHours: parseInt(
            (await databaseService.getSystemState(
              'autopost_sales_max_age_hours'
            )) || '1'
          ),
        };

        const registrationsSettings = {
          enabled:
            ((await databaseService.getSystemState(
              'autopost_registrations_enabled'
            )) || 'true') === 'true',
          minEthDefault: parseFloat(
            (await databaseService.getSystemState(
              'autopost_registrations_min_eth_default'
            )) || '0.05'
          ),
          minEth10kClub: parseFloat(
            (await databaseService.getSystemState(
              'autopost_registrations_min_eth_10k'
            )) || '0.2'
          ),
          minEth999Club: parseFloat(
            (await databaseService.getSystemState(
              'autopost_registrations_min_eth_999'
            )) || '0.1'
          ),
          maxAgeHours: parseInt(
            (await databaseService.getSystemState(
              'autopost_registrations_max_age_hours'
            )) || '2'
          ),
        };

        const bidsSettings = {
          enabled:
            ((await databaseService.getSystemState('autopost_bids_enabled')) ||
              'true') === 'true',
          minEthDefault: parseFloat(
            (await databaseService.getSystemState(
              'autopost_bids_min_eth_default'
            )) || '0.2'
          ),
          minEth10kClub: parseFloat(
            (await databaseService.getSystemState(
              'autopost_bids_min_eth_10k'
            )) || '1.0'
          ),
          minEth999Club: parseFloat(
            (await databaseService.getSystemState(
              'autopost_bids_min_eth_999'
            )) || '0.5'
          ),
          maxAgeHours: parseInt(
            (await databaseService.getSystemState(
              'autopost_bids_max_age_hours'
            )) || '24'
          ),
        };

        // Renewals: no club tiers (decided: bulk renewals span many clubs).
        const renewalsSettings = {
          enabled:
            ((await databaseService.getSystemState(
              'autopost_renewals_enabled'
            )) || 'true') === 'true',
          minEthDefault: parseFloat(
            (await databaseService.getSystemState(
              'autopost_renewals_min_eth_default'
            )) || '0.1'
          ),
          maxAgeHours: parseInt(
            (await databaseService.getSystemState(
              'autopost_renewals_max_age_hours'
            )) || '4'
          ),
        };

        res.json({
          success: true,
          settings: {
            sales: salesSettings,
            registrations: registrationsSettings,
            bids: bidsSettings,
            renewals: renewalsSettings,
          },
        });
      } catch (error: any) {
        logger.error('Failed to load auto-post settings:', error.message);
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.post('/api/admin/autopost-settings', requireAuth, async (req, res) => {
      try {
        const { transactionType, settings } = req.body;

        // Validate transaction type
        if (
          !['sales', 'registrations', 'bids', 'renewals'].includes(
            transactionType
          )
        ) {
          return res.status(400).json({
            success: false,
            error:
              'transactionType must be one of: sales, registrations, bids, renewals',
          });
        }

        const {
          enabled,
          minEthDefault,
          minEth10kClub,
          minEth999Club,
          maxAgeHours,
        } = settings;

        // Validate inputs
        if (typeof enabled !== 'boolean') {
          return res.status(400).json({
            success: false,
            error: 'enabled must be a boolean',
          });
        }

        if (typeof minEthDefault !== 'number' || minEthDefault < 0) {
          return res.status(400).json({
            success: false,
            error: 'minEthDefault must be a positive number',
          });
        }

        // Club-tier minimums are optional — renewals don't use them (decided: bulk
        // renewals span many clubs so club logic doesn't map cleanly). For other types
        // they're required.
        const hasClubTiers = transactionType !== 'renewals';
        if (hasClubTiers) {
          if (typeof minEth10kClub !== 'number' || minEth10kClub < 0) {
            return res.status(400).json({
              success: false,
              error: 'minEth10kClub must be a positive number',
            });
          }
          if (typeof minEth999Club !== 'number' || minEth999Club < 0) {
            return res.status(400).json({
              success: false,
              error: 'minEth999Club must be a positive number',
            });
          }
        }

        if (
          typeof maxAgeHours !== 'number' ||
          maxAgeHours < 1 ||
          maxAgeHours > 168
        ) {
          return res.status(400).json({
            success: false,
            error: 'maxAgeHours must be between 1 and 168 (1 week)',
          });
        }

        // Save transaction-specific settings to database
        const prefix = `autopost_${transactionType}`;
        await databaseService.setSystemState(
          `${prefix}_enabled`,
          enabled.toString()
        );
        await databaseService.setSystemState(
          `${prefix}_min_eth_default`,
          minEthDefault.toString()
        );
        if (hasClubTiers) {
          await databaseService.setSystemState(
            `${prefix}_min_eth_10k`,
            minEth10kClub.toString()
          );
          await databaseService.setSystemState(
            `${prefix}_min_eth_999`,
            minEth999Club.toString()
          );
        }
        await databaseService.setSystemState(
          `${prefix}_max_age_hours`,
          maxAgeHours.toString()
        );

        logger.info(`Auto-post ${transactionType} settings updated:`, {
          enabled,
          minEthDefault,
          ...(hasClubTiers ? { minEth10kClub, minEth999Club } : {}),
          maxAgeHours,
        });

        res.json({
          success: true,
          message: `Auto-post ${transactionType} settings saved successfully`,
          transactionType,
          settings: {
            enabled,
            minEthDefault,
            ...(hasClubTiers ? { minEth10kClub, minEth999Club } : {}),
            maxAgeHours,
          },
        });
      } catch (error: any) {
        logger.error('Failed to save auto-post settings:', error.message);
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    // Bid Blacklist API endpoints
    app.get('/api/admin/bid-blacklist', requireAuth, async (req, res) => {
      try {
        const blacklist = await databaseService.getBidBlacklist();
        res.json({
          success: true,
          blacklist,
        });
      } catch (error: any) {
        logger.error('Failed to get bid blacklist:', error.message);
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.post('/api/admin/bid-blacklist', requireAuth, async (req, res) => {
      try {
        const { names } = req.body;

        if (!names || !Array.isArray(names)) {
          return res.status(400).json({
            success: false,
            error: 'names must be an array of strings',
          });
        }

        // Add each name to the blacklist
        for (const name of names) {
          if (typeof name === 'string' && name.trim()) {
            await databaseService.addToBidBlacklist(name);
          }
        }

        const blacklist = await databaseService.getBidBlacklist();
        res.json({
          success: true,
          message: `Added ${names.length} name(s) to blacklist`,
          blacklist,
        });
      } catch (error: any) {
        logger.error('Failed to add to bid blacklist:', error.message);
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.delete('/api/admin/bid-blacklist', requireAuth, async (req, res) => {
      try {
        const { name } = req.body;

        if (!name || typeof name !== 'string') {
          return res.status(400).json({
            success: false,
            error: 'name must be a string',
          });
        }

        await databaseService.removeFromBidBlacklist(name);
        const blacklist = await databaseService.getBidBlacklist();

        res.json({
          success: true,
          message: `Removed "${name}" from blacklist`,
          blacklist,
        });
      } catch (error: any) {
        logger.error('Failed to remove from bid blacklist:', error.message);
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    // Address Blacklist API endpoints (wallet-level filtering for wash trades)
    app.get('/api/admin/address-blacklist', requireAuth, async (req, res) => {
      try {
        const blacklist = await databaseService.getAddressBlacklist();
        res.json({
          success: true,
          blacklist,
        });
      } catch (error: any) {
        logger.error('Failed to get address blacklist:', error.message);
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.post('/api/admin/address-blacklist', requireAuth, async (req, res) => {
      try {
        const { addresses } = req.body;

        if (!addresses || !Array.isArray(addresses)) {
          return res.status(400).json({
            success: false,
            error: 'addresses must be an array of strings',
          });
        }

        // Add each address to the blacklist
        for (const address of addresses) {
          if (typeof address === 'string' && address.trim()) {
            await databaseService.addToAddressBlacklist(address);
          }
        }

        const blacklist = await databaseService.getAddressBlacklist();
        res.json({
          success: true,
          message: `Added ${addresses.length} address(es) to blacklist`,
          blacklist,
        });
      } catch (error: any) {
        logger.error('Failed to add to address blacklist:', error.message);
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.delete(
      '/api/admin/address-blacklist',
      requireAuth,
      async (req, res) => {
        try {
          const { address } = req.body;

          if (!address || typeof address !== 'string') {
            return res.status(400).json({
              success: false,
              error: 'address must be a string',
            });
          }

          await databaseService.removeFromAddressBlacklist(address);
          const blacklist = await databaseService.getAddressBlacklist();

          res.json({
            success: true,
            message: `Removed "${address}" from blacklist`,
            blacklist,
          });
        } catch (error: any) {
          logger.error(
            'Failed to remove from address blacklist:',
            error.message
          );
          res.status(500).json({
            success: false,
            error: error.message,
          });
        }
      }
    );

    // Twitter API endpoints
    app.get('/api/twitter/test', requireAuth, async (req, res) => {
      try {
        const configValidation = twitterService.validateConfig();
        if (!configValidation.valid) {
          return res.status(400).json({
            success: false,
            error: 'Twitter API configuration incomplete',
            missingFields: configValidation.missingFields,
          });
        }

        const result = await twitterService.testConnection();
        res.json({
          success: result.success,
          data: result.user,
          error: result.error,
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.post('/api/twitter/test-post', requireAuth, async (req, res) => {
      try {
        const configValidation = twitterService.validateConfig();
        if (!configValidation.valid) {
          return res.status(400).json({
            success: false,
            error: 'Twitter API configuration incomplete',
            missingFields: configValidation.missingFields,
          });
        }

        const testMessage = `🤖 ENS Market Bot Test Tweet - ${new Date().toISOString()}`;
        const result = await twitterService.postTweet(testMessage);

        res.json({
          success: result.success,
          tweetId: result.tweetId,
          error: result.error,
          message: testMessage,
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.get('/api/twitter/config-status', requireAuth, (req, res) => {
      try {
        const configValidation = twitterService.validateConfig();
        res.json({
          success: true,
          data: {
            configured: configValidation.valid,
            missingFields: configValidation.missingFields,
            hasApiKey: !!config.twitter.apiKey,
            hasApiSecret: !!config.twitter.apiSecret,
            hasAccessToken: !!config.twitter.accessToken,
            hasAccessTokenSecret: !!config.twitter.accessTokenSecret,
          },
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.get('/api/twitter/rate-limit-status', requireAuth, async (req, res) => {
      try {
        const rateLimitInfo = await rateLimitService.getDetailedRateLimitInfo();
        res.json({
          success: true,
          data: rateLimitInfo,
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.post('/api/twitter/send-test-tweet', requireAuth, async (req, res) => {
      try {
        const configValidation = twitterService.validateConfig();
        if (!configValidation.valid) {
          return res.status(400).json({
            success: false,
            error: 'Twitter API configuration incomplete',
            missingFields: configValidation.missingFields,
          });
        }

        // Check rate limit first
        await rateLimitService.validateTweetPost();

        // Get the latest sale
        const unpostedSales = await databaseService.getRecentSales(1);
        if (unpostedSales.length === 0) {
          return res.status(404).json({
            success: false,
            error: 'No unposted sales available to tweet',
          });
        }

        const sale = unpostedSales[0];

        // Check address blacklist (buyer or seller)
        if (
          sale.buyerAddress &&
          (await databaseService.isAddressBlacklisted(sale.buyerAddress))
        ) {
          const truncated =
            sale.buyerAddress.slice(0, 6) + '...' + sale.buyerAddress.slice(-4);
          return res.status(403).json({
            success: false,
            error: `Buyer address ${truncated} is on the address blacklist`,
          });
        }
        if (
          sale.sellerAddress &&
          (await databaseService.isAddressBlacklisted(sale.sellerAddress))
        ) {
          const truncated =
            sale.sellerAddress.slice(0, 6) +
            '...' +
            sale.sellerAddress.slice(-4);
          return res.status(403).json({
            success: false,
            error: `Seller address ${truncated} is on the address blacklist`,
          });
        }

        // Format the tweet with name resolution
        const formattedTweet = await newTweetFormatter.generateTweet(sale);

        if (!formattedTweet.isValid) {
          return res.status(400).json({
            success: false,
            error: 'Unable to format tweet properly',
            details: formattedTweet,
          });
        }

        // Post to Twitter
        const tweetResult = await twitterService.postTweet(formattedTweet.text);

        if (tweetResult.success && tweetResult.tweetId) {
          // Record successful post in rate limiter
          await rateLimitService.recordTweetPost(
            tweetResult.tweetId,
            tweetResult.postedText || formattedTweet.text,
            sale.id
          );

          // Mark sale as posted in database
          await databaseService.markAsPosted(sale.id!, tweetResult.tweetId);

          // Get updated rate limit status
          const rateLimitStatus = await rateLimitService.canPostTweet();

          res.json({
            success: true,
            data: {
              tweetId: tweetResult.tweetId,
              tweetContent: tweetResult.postedText || formattedTweet.text,
              characterCount: formattedTweet.characterCount,
              saleId: sale.id,
              rateLimitStatus,
            },
          });
        } else {
          // Record failed post
          await rateLimitService.recordFailedTweetPost(
            formattedTweet.text,
            tweetResult.error || 'Unknown error',
            sale.id
          );

          res.status(500).json({
            success: false,
            error: 'Failed to post tweet',
            twitterError: tweetResult.error,
            tweetContent: formattedTweet.text,
          });
        }
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.get(
      '/api/twitter/preview-tweet/:saleId',
      requireAuth,
      async (req, res) => {
        try {
          const saleId = parseInt(req.params.saleId);
          if (isNaN(saleId)) {
            return res.status(400).json({
              success: false,
              error: 'Invalid sale ID',
            });
          }

          // Get the sale from database
          const unpostedSales = await databaseService.getRecentSales(500);
          const sale = unpostedSales.find((s) => s.id === saleId);

          if (!sale) {
            return res.status(404).json({
              success: false,
              error: 'Sale not found',
            });
          }

          // Generate tweet previews with name resolution
          const previews = await newTweetFormatter.previewTweet(sale);

          res.json({
            success: true,
            data: {
              sale: {
                id: sale.id,
                transactionHash: sale.transactionHash,
                contractAddress: sale.contractAddress,
                tokenId: sale.tokenId,
                priceAmount: sale.priceAmount,
                priceUsd: sale.priceUsd,
                currencySymbol: sale.currencySymbol || 'ETH',
                marketplace: sale.marketplace,
              },
              previews,
            },
          });
        } catch (error: any) {
          res.status(500).json({
            success: false,
            error: error.message,
          });
        }
      }
    );

    app.post(
      '/api/twitter/post-sale/:saleId',
      requireAuth,
      async (req, res) => {
        try {
          const configValidation = twitterService.validateConfig();
          if (!configValidation.valid) {
            return res.status(400).json({
              success: false,
              error: 'Twitter API configuration incomplete',
              missingFields: configValidation.missingFields,
            });
          }

          const saleId = parseInt(req.params.saleId);
          if (isNaN(saleId)) {
            return res.status(400).json({
              success: false,
              error: 'Invalid sale ID',
            });
          }

          // Get the sale from database
          const unpostedSales = await databaseService.getRecentSales(500);
          const sale = unpostedSales.find((s) => s.id === saleId);

          if (!sale) {
            return res.status(404).json({
              success: false,
              error: 'Sale not found',
            });
          }

          // Comment out for testing - allow reposting already posted sales
          // if (sale.posted) {
          //   return res.status(400).json({
          //     success: false,
          //     error: 'Sale has already been posted to Twitter'
          //   });
          // }

          // Check address blacklist (buyer or seller)
          if (
            sale.buyerAddress &&
            (await databaseService.isAddressBlacklisted(sale.buyerAddress))
          ) {
            const truncated =
              sale.buyerAddress.slice(0, 6) +
              '...' +
              sale.buyerAddress.slice(-4);
            return res.status(403).json({
              success: false,
              error: `Buyer address ${truncated} is on the address blacklist`,
            });
          }
          if (
            sale.sellerAddress &&
            (await databaseService.isAddressBlacklisted(sale.sellerAddress))
          ) {
            const truncated =
              sale.sellerAddress.slice(0, 6) +
              '...' +
              sale.sellerAddress.slice(-4);
            return res.status(403).json({
              success: false,
              error: `Seller address ${truncated} is on the address blacklist`,
            });
          }

          // Check rate limit first
          await rateLimitService.validateTweetPost();

          // Format the tweet with name resolution
          const formattedTweet = await newTweetFormatter.generateTweet(sale);

          if (!formattedTweet.isValid) {
            return res.status(400).json({
              success: false,
              error: 'Unable to format tweet properly',
              details: formattedTweet,
            });
          }

          // Post to Twitter
          const tweetResult = await twitterService.postTweet(
            formattedTweet.text
          );

          if (tweetResult.success && tweetResult.tweetId) {
            // Record successful post in rate limiter
            await rateLimitService.recordTweetPost(
              tweetResult.tweetId,
              tweetResult.postedText || formattedTweet.text,
              saleId
            );

            // Mark as posted in database
            await databaseService.markAsPosted(saleId, tweetResult.tweetId);

            // Get updated rate limit status
            const rateLimitStatus = await rateLimitService.canPostTweet();

            res.json({
              success: true,
              data: {
                tweetId: tweetResult.tweetId,
                tweetContent: formattedTweet.text,
                characterCount: formattedTweet.characterCount,
                saleId: saleId,
                rateLimitStatus,
              },
            });
          } else {
            // Record failed post
            await rateLimitService.recordFailedTweetPost(
              formattedTweet.text,
              tweetResult.error || 'Unknown error',
              saleId
            );

            res.status(500).json({
              success: false,
              error: 'Failed to post tweet',
              twitterError: tweetResult.error,
              tweetContent: formattedTweet.text,
            });
          }
        } catch (error: any) {
          res.status(500).json({
            success: false,
            error: error.message,
          });
        }
      }
    );

    // New Tweet Generation API endpoints
    app.get('/api/tweet/generate/:saleId', requireAuth, async (req, res) => {
      try {
        const saleId = parseInt(req.params.saleId);
        if (isNaN(saleId)) {
          return res.status(400).json({
            success: false,
            error: 'Invalid sale ID',
          });
        }

        // Get the sale from database
        const unpostedSales = await databaseService.getRecentSales(500);
        const sale = unpostedSales.find((s) => s.id === saleId);

        if (!sale) {
          return res.status(404).json({
            success: false,
            error: 'Sale not found',
          });
        }

        // Generate new format tweet with preview
        const preview = await newTweetFormatter.previewTweet(sale);

        res.json({
          success: true,
          data: {
            sale: {
              id: sale.id,
              transactionHash: sale.transactionHash,
              nftName: sale.nftName,
              priceAmount: sale.priceAmount,
              priceUsd: sale.priceUsd,
              currencySymbol: sale.currencySymbol || 'ETH',
              buyerAddress: sale.buyerAddress,
              sellerAddress: sale.sellerAddress,
            },
            tweet: preview.tweet,
            validation: preview.validation,
            breakdown: preview.breakdown,
            imageUrl: preview.tweet.imageUrl,
            hasImage: !!preview.tweet.imageBuffer,
          },
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.post('/api/tweet/send/:saleId', requireAuth, async (req, res) => {
      try {
        const configValidation = twitterService.validateConfig();
        if (!configValidation.valid) {
          return res.status(400).json({
            success: false,
            error: 'Twitter API configuration incomplete',
            missingFields: configValidation.missingFields,
          });
        }

        const saleId = parseInt(req.params.saleId);
        if (isNaN(saleId)) {
          return res.status(400).json({
            success: false,
            error: 'Invalid sale ID',
          });
        }

        // Get the sale from database
        const unpostedSales = await databaseService.getRecentSales(500);
        const sale = unpostedSales.find((s) => s.id === saleId);

        if (!sale) {
          return res.status(404).json({
            success: false,
            error: 'Sale not found',
          });
        }

        // Comment out for testing - allow reposting already posted sales
        // if (sale.posted) {
        //   return res.status(400).json({
        //     success: false,
        //     error: 'Sale has already been posted to Twitter'
        //   });
        // }

        // Check address blacklist (buyer or seller)
        if (
          sale.buyerAddress &&
          (await databaseService.isAddressBlacklisted(sale.buyerAddress))
        ) {
          const truncated =
            sale.buyerAddress.slice(0, 6) + '...' + sale.buyerAddress.slice(-4);
          return res.status(403).json({
            success: false,
            error: `Buyer address ${truncated} is on the address blacklist`,
          });
        }
        if (
          sale.sellerAddress &&
          (await databaseService.isAddressBlacklisted(sale.sellerAddress))
        ) {
          const truncated =
            sale.sellerAddress.slice(0, 6) +
            '...' +
            sale.sellerAddress.slice(-4);
          return res.status(403).json({
            success: false,
            error: `Seller address ${truncated} is on the address blacklist`,
          });
        }

        // Check rate limit first
        await rateLimitService.validateTweetPost();

        // Generate new format tweet
        const generatedTweet = await newTweetFormatter.generateTweet(sale);

        if (!generatedTweet.isValid) {
          return res.status(400).json({
            success: false,
            error: 'Unable to generate valid tweet',
            details: generatedTweet,
          });
        }

        // Post to Twitter with image
        const tweetResult = await twitterService.postTweet(
          generatedTweet.text,
          generatedTweet.imageBuffer
        );

        if (tweetResult.success && tweetResult.tweetId) {
          // Record successful post in rate limiter
          await rateLimitService.recordTweetPost(
            tweetResult.tweetId,
            tweetResult.postedText || generatedTweet.text,
            saleId
          );

          // Mark as posted in database
          await databaseService.markAsPosted(saleId, tweetResult.tweetId);

          // Get updated rate limit status
          const rateLimitStatus = await rateLimitService.canPostTweet();

          res.json({
            success: true,
            data: {
              tweetId: tweetResult.tweetId,
              tweetContent: tweetResult.postedText || generatedTweet.text,
              characterCount: generatedTweet.characterCount,
              saleId: saleId,
              rateLimitStatus,
              hasImage: !!generatedTweet.imageBuffer,
            },
          });
        } else {
          // Record failed post
          await rateLimitService.recordFailedTweetPost(
            generatedTweet.text,
            tweetResult.error || 'Unknown error',
            saleId
          );

          res.status(500).json({
            success: false,
            error: 'Failed to post tweet',
            twitterError: tweetResult.error,
            tweetContent: generatedTweet.text,
          });
        }
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    // Registration Tweet Generation API endpoints
    app.get(
      '/api/registration/tweet/generate/:registrationId',
      requireAuth,
      async (req, res) => {
        try {
          const registrationId = parseInt(req.params.registrationId);
          if (isNaN(registrationId)) {
            return res.status(400).json({
              success: false,
              error: 'Invalid registration ID',
            });
          }

          // Get the registration from database
          const unpostedRegistrations =
            await databaseService.getRecentRegistrations(500);
          const registration = unpostedRegistrations.find(
            (r) => r.id === registrationId
          );

          if (!registration) {
            return res.status(404).json({
              success: false,
              error: 'Registration not found',
            });
          }

          // Generate registration tweet with preview
          const preview =
            await newTweetFormatter.previewRegistrationTweet(registration);

          res.json({
            success: true,
            data: {
              registration: {
                id: registration.id,
                transactionHash: registration.transactionHash,
                ensName: registration.ensName,
                fullName: registration.fullName,
                costEth: registration.costEth,
                costUsd: registration.costUsd,
                ownerAddress: registration.ownerAddress,
              },
              tweet: preview.tweet,
              validation: preview.validation,
              breakdown: preview.breakdown,
              imageUrl: preview.tweet.imageUrl,
              hasImage: !!preview.tweet.imageBuffer,
            },
          });
        } catch (error: any) {
          res.status(500).json({
            success: false,
            error: error.message,
          });
        }
      }
    );

    app.post(
      '/api/registration/tweet/send/:registrationId',
      requireAuth,
      async (req, res) => {
        try {
          const configValidation = twitterService.validateConfig();
          if (!configValidation.valid) {
            return res.status(400).json({
              success: false,
              error: 'Twitter API configuration incomplete',
              missingFields: configValidation.missingFields,
            });
          }

          const registrationId = parseInt(req.params.registrationId);
          if (isNaN(registrationId)) {
            return res.status(400).json({
              success: false,
              error: 'Invalid registration ID',
            });
          }

          // Get the registration from database
          const unpostedRegistrations =
            await databaseService.getRecentRegistrations(500);
          const registration = unpostedRegistrations.find(
            (r) => r.id === registrationId
          );

          if (!registration) {
            return res.status(404).json({
              success: false,
              error: 'Registration not found',
            });
          }

          // Comment out for testing - allow reposting already posted registrations
          // if (registration.posted) {
          //   return res.status(400).json({
          //     success: false,
          //     error: 'Registration has already been posted to Twitter'
          //   });
          // }

          // Check rate limit first
          await rateLimitService.validateTweetPost();

          // Generate registration tweet
          const generatedTweet =
            await newTweetFormatter.generateRegistrationTweet(registration);

          if (!generatedTweet.isValid) {
            return res.status(400).json({
              success: false,
              error: 'Unable to generate valid registration tweet',
              details: generatedTweet,
            });
          }

          // Post to Twitter with image
          const tweetResult = await twitterService.postTweet(
            generatedTweet.text,
            generatedTweet.imageBuffer
          );

          if (tweetResult.success && tweetResult.tweetId) {
            // Record successful post in rate limiter
            await rateLimitService.recordTweetPost(
              tweetResult.tweetId,
              tweetResult.postedText || generatedTweet.text
            );

            // Mark registration as posted in database
            await databaseService.markRegistrationAsPosted(
              registrationId,
              tweetResult.tweetId
            );

            // Get updated rate limit status
            const rateLimitStatus = await rateLimitService.canPostTweet();

            res.json({
              success: true,
              data: {
                tweetId: tweetResult.tweetId,
                tweetContent: tweetResult.postedText || generatedTweet.text,
                characterCount: generatedTweet.characterCount,
                registrationId: registrationId,
                rateLimitStatus,
                hasImage: !!generatedTweet.imageBuffer,
              },
            });
          } else {
            // Record failed post
            await rateLimitService.recordFailedTweetPost(
              generatedTweet.text,
              tweetResult.error || 'Unknown error'
            );

            res.status(500).json({
              success: false,
              error: 'Failed to post registration tweet',
              twitterError: tweetResult.error,
              tweetContent: generatedTweet.text,
            });
          }
        } catch (error: any) {
          res.status(500).json({
            success: false,
            error: error.message,
          });
        }
      }
    );

    // Bid Tweet Generation API endpoints
    app.get('/api/bid/tweet/generate/:bidId', requireAuth, async (req, res) => {
      try {
        const bidId = parseInt(req.params.bidId);
        if (isNaN(bidId)) {
          return res.status(400).json({
            success: false,
            error: 'Invalid bid ID',
          });
        }

        // Get the bid from database
        const unpostedBids = await databaseService.getRecentBids(500);
        const bid = unpostedBids.find((b) => b.id === bidId);

        if (!bid) {
          return res.status(404).json({
            success: false,
            error: 'Bid not found or already posted',
          });
        }

        // Generate preview without posting
        const preview = await newTweetFormatter.previewBidTweet(bid);

        res.json({
          success: true,
          data: {
            tweet: preview.tweet,
            breakdown: preview.breakdown,
            imageUrl: preview.tweet.imageUrl,
            hasImage: !!preview.tweet.imageBuffer,
          },
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.post('/api/bid/tweet/send/:bidId', requireAuth, async (req, res) => {
      try {
        const bidId = parseInt(req.params.bidId);
        if (isNaN(bidId)) {
          return res.status(400).json({
            success: false,
            error: 'Invalid bid ID',
          });
        }

        // Get the bid from database
        const unpostedBids = await databaseService.getRecentBids(500);
        const bid = unpostedBids.find((b) => b.id === bidId);

        if (!bid) {
          return res.status(404).json({
            success: false,
            error: 'Bid not found or already posted',
          });
        }

        // Check address blacklist (bidder/maker)
        if (
          bid.makerAddress &&
          (await databaseService.isAddressBlacklisted(bid.makerAddress))
        ) {
          const truncated =
            bid.makerAddress.slice(0, 6) + '...' + bid.makerAddress.slice(-4);
          return res.status(403).json({
            success: false,
            error: `Bidder address ${truncated} is on the address blacklist`,
          });
        }

        // Check rate limit first
        await rateLimitService.validateTweetPost();

        // Generate bid tweet
        const generatedTweet = await newTweetFormatter.generateBidTweet(bid);

        if (!generatedTweet.isValid) {
          return res.status(400).json({
            success: false,
            error: 'Unable to generate valid bid tweet',
            details: generatedTweet,
          });
        }

        // Post to Twitter with image
        const tweetResult = await twitterService.postTweet(
          generatedTweet.text,
          generatedTweet.imageBuffer
        );

        if (tweetResult.success && tweetResult.tweetId) {
          // Record successful post in rate limiter
          await rateLimitService.recordTweetPost(
            tweetResult.tweetId,
            tweetResult.postedText || generatedTweet.text
          );

          // Mark bid as posted in database
          await databaseService.markBidAsPosted(bidId, tweetResult.tweetId);

          res.json({
            success: true,
            tweetId: tweetResult.tweetId,
            message: `Bid tweet posted successfully: ${tweetResult.tweetId}`,
          });
        } else {
          res.status(500).json({
            success: false,
            error: tweetResult.error || 'Failed to post bid tweet',
          });
        }
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    // ────────────────────────────────────────────────────────────────────────
    // Renewal Tweet Generation API endpoints
    // Renewals are tx-keyed (not row-keyed) — a single tx may contain 100+ rows.
    // The dashboard fetches all rows for a given tx_hash before generating/posting.
    // ────────────────────────────────────────────────────────────────────────

    app.get(
      '/api/renewal/tweet/generate/:txHash',
      requireAuth,
      async (req, res) => {
        try {
          const txHash = req.params.txHash;
          if (!txHash || !txHash.startsWith('0x')) {
            return res.status(400).json({
              success: false,
              error: 'Invalid transaction hash (must start with 0x)',
            });
          }

          const renewals = await databaseService.getRenewalsByTxHash(txHash);
          if (renewals.length === 0) {
            return res.status(404).json({
              success: false,
              error: `No renewal rows found for tx ${txHash.slice(0, 12)}…`,
            });
          }

          const preview = await newTweetFormatter.previewRenewalTweet(renewals);
          const sample = renewals[0];

          res.json({
            success: true,
            data: {
              renewal: {
                txHash,
                renewerAddress: sample.renewerAddress,
                blockNumber: sample.blockNumber,
                blockTimestamp: sample.blockTimestamp,
                nameCount: renewals.length,
                posted: sample.posted,
                tweetId: sample.tweetId || null,
              },
              tweet: preview.tweet,
              validation: preview.validation,
              breakdown: preview.breakdown,
              imageUrl: preview.tweet.imageUrl,
              hasImage: !!preview.tweet.imageBuffer,
            },
          });
        } catch (error: any) {
          res.status(500).json({
            success: false,
            error: error.message,
          });
        }
      }
    );

    app.post(
      '/api/renewal/tweet/send/:txHash',
      requireAuth,
      async (req, res) => {
        try {
          const configValidation = twitterService.validateConfig();
          if (!configValidation.valid) {
            return res.status(400).json({
              success: false,
              error: 'Twitter API configuration incomplete',
              missingFields: configValidation.missingFields,
            });
          }

          const txHash = req.params.txHash;
          if (!txHash || !txHash.startsWith('0x')) {
            return res.status(400).json({
              success: false,
              error: 'Invalid transaction hash (must start with 0x)',
            });
          }

          const renewals = await databaseService.getRenewalsByTxHash(txHash);
          if (renewals.length === 0) {
            return res.status(404).json({
              success: false,
              error: `No renewal rows found for tx ${txHash.slice(0, 12)}…`,
            });
          }

          // Allow re-posting (matches the registration endpoint behaviour — testing/preview friendly)

          // Rate limit gate
          await rateLimitService.validateTweetPost();

          // Generate
          const generatedTweet =
            await newTweetFormatter.generateRenewalTweet(renewals);
          if (!generatedTweet.isValid) {
            return res.status(400).json({
              success: false,
              error: 'Unable to generate valid renewal tweet',
              details: generatedTweet,
            });
          }

          // Post to Twitter (with image)
          const tweetResult = await twitterService.postTweet(
            generatedTweet.text,
            generatedTweet.imageBuffer
          );

          if (tweetResult.success && tweetResult.tweetId) {
            await rateLimitService.recordTweetPost(
              tweetResult.tweetId,
              tweetResult.postedText || generatedTweet.text
            );

            // Mark ALL rows for the tx as posted in a single SQL statement.
            // The statement-level posted_renewal_tx trigger fires once → one AI reply queued (Phase 6).
            await databaseService.markRenewalTxAsPosted(
              txHash,
              tweetResult.tweetId
            );

            const rateLimitStatus = await rateLimitService.canPostTweet();
            res.json({
              success: true,
              data: {
                tweetId: tweetResult.tweetId,
                tweetContent: tweetResult.postedText || generatedTweet.text,
                characterCount: generatedTweet.characterCount,
                txHash,
                nameCount: renewals.length,
                rateLimitStatus,
                hasImage: !!generatedTweet.imageBuffer,
              },
            });
          } else {
            await rateLimitService.recordFailedTweetPost(
              generatedTweet.text,
              tweetResult.error || 'Unknown error'
            );
            res.status(500).json({
              success: false,
              error: 'Failed to post renewal tweet',
              twitterError: tweetResult.error,
              tweetContent: generatedTweet.text,
            });
          }
        } catch (error: any) {
          res.status(500).json({
            success: false,
            error: error.message,
          });
        }
      }
    );

    app.get('/api/unposted-bids', requireAuth, async (req, res) => {
      try {
        const limit = parseInt(req.query.limit as string) || 500; // Increased for testing
        const recentBids = await databaseService.getRecentBids(limit); // Changed to get ALL bids
        res.json({
          success: true,
          data: recentBids,
          count: recentBids.length,
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    // Twitter History API endpoint
    app.get('/api/twitter/history', requireAuth, async (req, res) => {
      try {
        const hoursBack = parseInt(req.query.hours as string) || 24;
        const tweetHistory =
          await databaseService.getRecentTweetPosts(hoursBack);

        res.json({
          success: true,
          data: {
            tweets: tweetHistory,
            count: tweetHistory.length,
            hoursBack: hoursBack,
          },
        });
      } catch (error: any) {
        logger.error('Failed to fetch tweet history:', error.message);
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    // Image Generation API endpoints
    app.post(
      '/api/image/generate-custom-sale',
      requireAuth,
      async (req, res) => {
        const { ImageController } = await import(
          './controllers/imageController'
        );
        await ImageController.generateCustomImage(req, res);
      }
    );

    app.post(
      '/api/image/generate-custom-registration',
      requireAuth,
      async (req, res) => {
        try {
          const { mockData } = req.body;

          if (!mockData) {
            res.status(400).json({
              success: false,
              error: 'Mock data is required',
            });
            return;
          }

          // Get database service from app.locals
          const { databaseService } = req.app.locals;

          logger.info(
            'Generating custom registration image with provided data'
          );

          // Convert ImageData to RealImageData format for registration
          const realImageData = {
            priceEth: mockData.priceEth,
            priceUsd: mockData.priceUsd,
            ensName: mockData.ensName,
            buyerEns: mockData.buyerEns || 'New Owner',
            buyerAvatar: mockData.buyerAvatar || '',
            sellerEns: 'ENS DAO',
            sellerAvatar: '',
            transactionHash: '0x0000',
            saleId: 0,
            tokenId: '',
          };

          const startTime = Date.now();
          const { PuppeteerImageService } = await import(
            './services/puppeteerImageService'
          );
          const imageBuffer =
            await PuppeteerImageService.generateRegistrationImage(
              realImageData,
              databaseService
            );
          const endTime = Date.now();

          // Save image with timestamp
          const filename = `custom-registration-${Date.now()}.png`;
          const savedPath = await PuppeteerImageService.saveImageToFile(
            imageBuffer,
            filename,
            databaseService
          );

          // Create URL for the generated image
          const imageUrl = savedPath.startsWith('/api/images/')
            ? savedPath
            : `/generated-images/${filename}`;

          logger.info(
            `Custom registration image generated successfully: ${filename} (${endTime - startTime}ms)`
          );

          res.json({
            success: true,
            imageUrl,
            mockData,
            generationTime: endTime - startTime,
            dimensions: '1000x545px',
            filename,
          });
        } catch (error) {
          logger.error('Failed to generate custom registration image:', error);
          res.status(500).json({
            success: false,
            error:
              error instanceof Error ? error.message : 'Unknown error occurred',
          });
        }
      }
    );

    app.post(
      '/api/image/generate-custom-bid',
      requireAuth,
      async (req, res) => {
        try {
          const { mockData } = req.body;

          if (!mockData) {
            res.status(400).json({
              success: false,
              error: 'Mock data is required',
            });
            return;
          }

          // Get database service from app.locals
          const { databaseService } = req.app.locals;

          logger.info('Generating custom bid image with provided data');

          // Use ImageData format directly for bids
          const startTime = Date.now();
          const { PuppeteerImageService } = await import(
            './services/puppeteerImageService'
          );
          const imageBuffer = await PuppeteerImageService.generateBidImage(
            mockData,
            databaseService
          );
          const endTime = Date.now();

          // Save image with timestamp
          const filename = `custom-bid-${Date.now()}.png`;
          const savedPath = await PuppeteerImageService.saveImageToFile(
            imageBuffer,
            filename,
            databaseService
          );

          // Create URL for the generated image
          const imageUrl = savedPath.startsWith('/api/images/')
            ? savedPath
            : `/generated-images/${filename}`;

          logger.info(
            `Custom bid image generated successfully: ${filename} (${endTime - startTime}ms)`
          );

          res.json({
            success: true,
            imageUrl,
            mockData,
            generationTime: endTime - startTime,
            dimensions: '1000x545px',
            filename,
          });
        } catch (error) {
          logger.error('Failed to generate custom bid image:', error);
          res.status(500).json({
            success: false,
            error:
              error instanceof Error ? error.message : 'Unknown error occurred',
          });
        }
      }
    );

    // Serve generated images
    app.use(
      '/generated-images',
      express.static(path.join(__dirname, '../data'))
    );

    app.get('/api/database/sales', requireAuth, async (req, res) => {
      try {
        const page = parseInt(req.query.page as string) || 1;
        const limit = parseInt(req.query.limit as string) || 50;
        const offset = (page - 1) * limit;
        const search = (req.query.search as string) || '';
        const sortBy = (req.query.sortBy as string) || 'blockNumber';
        const sortOrder = (req.query.sortOrder as string) || 'desc';

        // Get total count first
        const stats = await databaseService.getStats();

        // Get all sales for proper pagination and filtering
        const allSales = await databaseService.getRecentSales(stats.totalSales);

        // Apply search filter if provided
        let filteredSales = allSales;
        if (search) {
          const searchLower = search.toLowerCase();
          filteredSales = allSales.filter(
            (sale) =>
              sale.transactionHash.toLowerCase().includes(searchLower) ||
              sale.contractAddress.toLowerCase().includes(searchLower) ||
              sale.marketplace.toLowerCase().includes(searchLower) ||
              sale.buyerAddress.toLowerCase().includes(searchLower) ||
              sale.sellerAddress.toLowerCase().includes(searchLower) ||
              sale.tokenId.includes(search) ||
              sale.priceAmount.includes(search)
          );
        }

        // Apply sorting
        filteredSales.sort((a, b) => {
          let aVal: any = a[sortBy as keyof typeof a];
          let bVal: any = b[sortBy as keyof typeof b];

          // Handle numeric fields
          if (sortBy === 'blockNumber' || sortBy === 'id') {
            aVal = Number(aVal);
            bVal = Number(bVal);
          } else if (sortBy === 'priceAmount') {
            aVal = parseFloat(aVal);
            bVal = parseFloat(bVal);
          }

          if (sortOrder === 'asc') {
            return aVal > bVal ? 1 : -1;
          } else {
            return aVal < bVal ? 1 : -1;
          }
        });

        // Apply pagination
        const paginatedSales = filteredSales.slice(offset, offset + limit);
        const totalFiltered = filteredSales.length;

        res.json({
          success: true,
          data: {
            sales: paginatedSales,
            pagination: {
              page,
              limit,
              total: totalFiltered,
              totalPages: Math.ceil(totalFiltered / limit),
              hasNext: page * limit < totalFiltered,
              hasPrev: page > 1,
            },
            stats: {
              totalSales: stats.totalSales,
              postedSales: stats.postedSales,
              unpostedSales: stats.unpostedSales,
              filteredResults: totalFiltered,
              searchTerm: search,
            },
          },
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.get('/api/database/registrations', requireAuth, async (req, res) => {
      try {
        const page = parseInt(req.query.page as string) || 1;
        const limit = parseInt(req.query.limit as string) || 25;
        const offset = (page - 1) * limit;
        const search = (req.query.search as string) || '';
        const sortBy = (req.query.sortBy as string) || 'blockNumber';
        const sortOrder = (req.query.sortOrder as string) || 'desc';

        // Get all registrations for proper pagination and filtering
        const allRegistrations =
          await databaseService.getRecentRegistrations(1000);

        // Apply search filter if provided
        let filteredRegistrations = allRegistrations;
        if (search) {
          const searchLower = search.toLowerCase();
          filteredRegistrations = allRegistrations.filter(
            (registration) =>
              registration.ensName.toLowerCase().includes(searchLower) ||
              registration.fullName.toLowerCase().includes(searchLower) ||
              registration.transactionHash
                .toLowerCase()
                .includes(searchLower) ||
              registration.ownerAddress.toLowerCase().includes(searchLower) ||
              registration.tokenId.includes(search) ||
              registration.costEth?.includes(search)
          );
        }

        // Apply sorting
        filteredRegistrations.sort((a, b) => {
          let aVal: any = a[sortBy as keyof typeof a];
          let bVal: any = b[sortBy as keyof typeof b];

          // Handle numeric fields
          if (sortBy === 'blockNumber' || sortBy === 'id') {
            aVal = Number(aVal);
            bVal = Number(bVal);
          } else if (sortBy === 'costEth') {
            aVal = parseFloat(aVal || '0');
            bVal = parseFloat(bVal || '0');
          }

          if (sortOrder === 'asc') {
            return aVal > bVal ? 1 : -1;
          } else {
            return aVal < bVal ? 1 : -1;
          }
        });

        // Apply pagination
        const paginatedRegistrations = filteredRegistrations.slice(
          offset,
          offset + limit
        );
        const totalFiltered = filteredRegistrations.length;

        // Calculate stats
        const totalRegistrations = allRegistrations.length;
        const pendingTweets = allRegistrations.filter((r) => !r.posted).length;
        const totalValue = allRegistrations.reduce(
          (sum, r) => sum + parseFloat(r.costEth || '0'),
          0
        );

        res.json({
          success: true,
          data: {
            registrations: paginatedRegistrations,
            pagination: {
              page,
              limit,
              total: totalFiltered,
              totalPages: Math.ceil(totalFiltered / limit),
              hasNext: page * limit < totalFiltered,
              hasPrev: page > 1,
            },
            stats: {
              totalRegistrations: totalRegistrations,
              pendingTweets: pendingTweets,
              totalValue: totalValue.toFixed(4),
              filteredResults: totalFiltered,
              searchTerm: search,
            },
          },
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    // Database renewals view — grouped by tx_hash (one entry per renewal tx).
    // Each entry rolls up all names renewed in that tx with total cost.
    app.get('/api/database/renewals', requireAuth, async (req, res) => {
      try {
        const page = parseInt(req.query.page as string) || 1;
        const limit = parseInt(req.query.limit as string) || 25;
        const offset = (page - 1) * limit;
        const search = (req.query.search as string) || '';
        const sortOrder = (req.query.sortOrder as string) || 'desc';

        // Pull recent rows and aggregate by tx_hash. We pull a generous limit
        // so pagination after grouping is meaningful even on bursty days.
        const allRows = await databaseService.getRecentRenewals(2000);

        // Group by tx_hash
        const txMap = new Map<string, typeof allRows>();
        for (const row of allRows) {
          const existing = txMap.get(row.transactionHash) || [];
          existing.push(row);
          txMap.set(row.transactionHash, existing);
        }

        // Build aggregated entries
        let txEntries = Array.from(txMap.entries()).map(([txHash, rows]) => {
          const totalEth = rows.reduce(
            (sum, r) => sum + parseFloat(r.costEth || '0'),
            0
          );
          const totalUsd = rows.reduce(
            (sum, r) => sum + parseFloat(r.costUsd || '0'),
            0
          );
          const sorted = [...rows].sort(
            (a, b) =>
              parseFloat(b.costEth || '0') - parseFloat(a.costEth || '0')
          );
          return {
            txHash,
            renewerAddress: rows[0]?.renewerAddress,
            blockNumber: rows[0]?.blockNumber,
            blockTimestamp: rows[0]?.blockTimestamp,
            posted: rows[0]?.posted,
            tweetId: rows[0]?.tweetId || null,
            nameCount: rows.length,
            totalCostEth: totalEth.toFixed(8),
            totalCostUsd: totalUsd > 0 ? totalUsd.toFixed(2) : null,
            // Top 3 names by cost — same shape as the tweet's "top" line, useful for the dashboard
            topNames: sorted.slice(0, 3).map((r) => ({
              ensName: r.ensName,
              fullName: r.fullName,
              costEth: r.costEth,
            })),
            // Full list of names for drill-down
            names: sorted.map((r) => ({
              ensName: r.ensName,
              fullName: r.fullName,
              costEth: r.costEth,
              costUsd: r.costUsd,
              ownerAddress: r.ownerAddress,
            })),
          };
        });

        // Search filter (matches against tx_hash, renewer, or any name in the tx)
        if (search) {
          const s = search.toLowerCase();
          txEntries = txEntries.filter(
            (tx) =>
              tx.txHash.toLowerCase().includes(s) ||
              (tx.renewerAddress?.toLowerCase().includes(s) ?? false) ||
              tx.names.some((n) => n.fullName.toLowerCase().includes(s))
          );
        }

        // Sort by block_number (newest/oldest first)
        txEntries.sort((a, b) => {
          const aNum = a.blockNumber || 0;
          const bNum = b.blockNumber || 0;
          return sortOrder === 'asc' ? aNum - bNum : bNum - aNum;
        });

        const totalFiltered = txEntries.length;
        const paginated = txEntries.slice(offset, offset + limit);

        // Stats across the full (un-paginated, un-filtered) set
        const totalTxs = txMap.size;
        const totalRows = allRows.length;
        const pendingTxs = txEntries.filter((t) => !t.posted).length;
        const totalValue = txEntries.reduce(
          (sum, t) => sum + parseFloat(t.totalCostEth),
          0
        );

        res.json({
          success: true,
          data: {
            renewals: paginated,
            pagination: {
              page,
              limit,
              total: totalFiltered,
              totalPages: Math.ceil(totalFiltered / limit),
              hasNext: page * limit < totalFiltered,
              hasPrev: page > 1,
            },
            stats: {
              totalTxs: totalTxs,
              totalRows: totalRows,
              pendingTxs: pendingTxs,
              totalValue: totalValue.toFixed(4),
              filteredResults: totalFiltered,
              searchTerm: search,
            },
          },
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.get('/api/database/bids', requireAuth, async (req, res) => {
      try {
        const page = parseInt(req.query.page as string) || 1;
        const limit = parseInt(req.query.limit as string) || 50;
        const offset = (page - 1) * limit;
        const search = (req.query.search as string) || '';
        const sortBy = (req.query.sortBy as string) || 'createdAtApi';
        const sortOrder = (req.query.sortOrder as string) || 'desc';

        // Get all bids for proper pagination and filtering
        const allBids = await databaseService.getRecentBids(1000);

        // Apply search filter if provided
        let filteredBids = allBids;
        if (search) {
          const searchLower = search.toLowerCase();
          filteredBids = allBids.filter(
            (bid) =>
              (bid.ensName &&
                bid.ensName.toLowerCase().includes(searchLower)) ||
              bid.bidId.toLowerCase().includes(searchLower) ||
              bid.makerAddress.toLowerCase().includes(searchLower) ||
              (bid.tokenId && bid.tokenId.includes(search)) ||
              bid.priceDecimal.includes(search)
          );
        }

        // Apply sorting
        filteredBids.sort((a, b) => {
          let aVal: any = a[sortBy as keyof typeof a];
          let bVal: any = b[sortBy as keyof typeof b];

          // Handle date sorting
          if (sortBy === 'createdAtApi' || sortBy === 'updatedAtApi') {
            aVal = new Date(aVal).getTime();
            bVal = new Date(bVal).getTime();
          }

          // Handle numeric sorting
          if (sortBy === 'priceDecimal' || sortBy === 'priceUsd') {
            aVal = parseFloat(aVal || '0');
            bVal = parseFloat(bVal || '0');
          }

          if (sortOrder === 'asc') {
            return aVal > bVal ? 1 : -1;
          } else {
            return aVal < bVal ? 1 : -1;
          }
        });

        // Apply pagination
        const paginatedBids = filteredBids.slice(offset, offset + limit);
        const totalFiltered = filteredBids.length;

        // Calculate stats
        const totalBids = allBids.length;
        const pendingTweets = allBids.filter((b) => !b.posted).length;
        const totalValue = allBids.reduce(
          (sum, b) => sum + parseFloat(b.priceDecimal || '0'),
          0
        );

        res.json({
          success: true,
          data: {
            bids: paginatedBids,
            pagination: {
              page,
              limit,
              total: totalFiltered,
              totalPages: Math.ceil(totalFiltered / limit),
              hasNext: page * limit < totalFiltered,
              hasPrev: page > 1,
            },
            stats: {
              totalBids: totalBids,
              pendingTweets: pendingTweets,
              totalValue: totalValue.toFixed(4),
              filteredResults: totalFiltered,
              searchTerm: search,
            },
          },
        });
      } catch (error: any) {
        logger.error('Database bids fetch error:', error.message);
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.get('/api/admin/bids', requireAuth, async (req, res) => {
      try {
        const page = parseInt(req.query.page as string) || 1;
        const limit = parseInt(req.query.limit as string) || 10;
        const offset = (page - 1) * limit;
        const search = (req.query.search as string) || '';
        const sortBy = (req.query.sortBy as string) || 'createdAtApi';
        const sortOrder = (req.query.sortOrder as string) || 'desc';
        const marketplaceFilter = (req.query.marketplace as string) || '';
        const statusFilter = (req.query.status as string) || '';

        // Get all bids for proper filtering and pagination
        const allBids = await databaseService.getRecentBids(1000);

        // Apply search filter if provided
        let filteredBids = allBids;
        if (search) {
          const searchLower = search.toLowerCase();
          filteredBids = allBids.filter(
            (bid) =>
              (bid.ensName &&
                bid.ensName.toLowerCase().includes(searchLower)) ||
              bid.bidId.toLowerCase().includes(searchLower) ||
              bid.makerAddress.toLowerCase().includes(searchLower) ||
              (bid.sourceName &&
                bid.sourceName.toLowerCase().includes(searchLower)) ||
              (bid.sourceDomain &&
                bid.sourceDomain.toLowerCase().includes(searchLower)) ||
              (bid.tokenId && bid.tokenId.includes(search))
          );
        }

        // Apply marketplace filter if provided
        if (marketplaceFilter) {
          filteredBids = filteredBids.filter(
            (bid) =>
              bid.sourceDomain &&
              bid.sourceDomain
                .toLowerCase()
                .includes(marketplaceFilter.toLowerCase())
          );
        }

        // Apply status filter if provided (check if bid is expired)
        if (statusFilter) {
          const now = Math.floor(Date.now() / 1000);
          filteredBids = filteredBids.filter((bid) => {
            const isExpired = bid.validUntil < now;
            if (statusFilter === 'active') {
              return !isExpired;
            } else if (statusFilter === 'expired') {
              return isExpired;
            }
            return true; // 'all' case
          });
        }

        // Apply sorting
        filteredBids.sort((a, b) => {
          let aVal: any = a[sortBy as keyof typeof a];
          let bVal: any = b[sortBy as keyof typeof b];

          // Handle numeric fields
          if (sortBy === 'priceDecimal') {
            aVal = parseFloat(aVal || '0');
            bVal = parseFloat(bVal || '0');
          } else if (
            sortBy === 'validUntil' ||
            sortBy === 'validFrom' ||
            sortBy === 'id'
          ) {
            aVal = Number(aVal);
            bVal = Number(bVal);
          } else if (sortBy === 'createdAtApi' || sortBy === 'updatedAtApi') {
            aVal = new Date(aVal).getTime();
            bVal = new Date(bVal).getTime();
          }

          if (sortOrder === 'asc') {
            return aVal > bVal ? 1 : -1;
          } else {
            return aVal < bVal ? 1 : -1;
          }
        });

        // Apply pagination
        const paginatedBids = filteredBids.slice(offset, offset + limit);
        const totalFiltered = filteredBids.length;

        res.json({
          success: true,
          bids: paginatedBids,
          total: totalFiltered,
          totalPages: Math.ceil(totalFiltered / limit),
          currentPage: page,
          hasNext: page * limit < totalFiltered,
          hasPrev: page > 1,
          stats: {
            totalBids: allBids.length,
            filteredBids: totalFiltered,
            activeBids: allBids.filter(
              (bid) => bid.validUntil > Math.floor(Date.now() / 1000)
            ).length,
            expiredBids: allBids.filter(
              (bid) => bid.validUntil <= Math.floor(Date.now() / 1000)
            ).length,
            searchTerm: search,
            marketplaceFilter,
            statusFilter,
          },
        });
      } catch (error: any) {
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    app.post('/api/database/migrate-schema', requireAuth, async (req, res) => {
      try {
        logger.warn(
          'Database schema migration requested - this will DROP and RECREATE tables!'
        );

        await databaseService.migrateSchema();

        res.json({
          success: true,
          message:
            'Database schema migration completed successfully. Tables recreated with new schema.',
        });
      } catch (error: any) {
        logger.error('Database schema migration failed:', error.message);
        res.status(500).json({
          success: false,
          error: error.message,
        });
      }
    });

    // Serve generated images from database
    app.get('/api/images/:filename', requireAuth, async (req, res) => {
      try {
        const { filename } = req.params;
        const imageData = await databaseService.getGeneratedImage(filename);

        if (!imageData) {
          return res.status(404).json({
            success: false,
            error: 'Image not found',
          });
        }

        res.setHeader('Content-Type', imageData.contentType);
        res.setHeader('Cache-Control', 'public, max-age=3600'); // Cache for 1 hour
        res.send(imageData.buffer);
      } catch (error: any) {
        logger.error('Error serving generated image:', error.message);
        res.status(500).json({
          success: false,
          error: 'Failed to retrieve image',
        });
      }
    });

    // Serve admin dashboard
    app.get('/', (req, res) => {
      res.sendFile(path.join(__dirname, '../public/index.html'));
    });

    // ENS Metadata interface
    interface ENSMetadata {
      name: string;
      description: string;
      image: string;
      image_url: string;
      attributes: any[];
    }

    // Contract format detection
    interface ContractFormat {
      type: 'legacy' | 'enhanced' | 'referral';
      description: string;
    }

    const CONTRACT_FORMATS: Record<string, ContractFormat> = {
      '0x283af0b28c62c092c9727f1ee09c02ca627eb7f5': {
        type: 'legacy',
        description: 'ENS ETH Registrar Controller (Legacy)',
      },
      '0x253553366da8546fc250f225fe3d25d0c782303b': {
        type: 'enhanced',
        description: 'ENS ETH Registrar Controller (v2)',
      },
      '0x59e16fccd424cc24e280be16e11bcd56fb0ce547': {
        type: 'referral',
        description: 'ENS ETH Registrar Controller (v3)',
      },
    };

    function getContractFormat(contractAddress: string): ContractFormat {
      const format = CONTRACT_FORMATS[contractAddress.toLowerCase()];
      return (
        format || {
          type: 'legacy',
          description: 'Unknown (defaulting to legacy)',
        }
      );
    }

    // Multi-format data extraction interface
    interface ExtractedRegistrationData {
      ensName: string;
      cost: string;
      contractFormat: 'legacy' | 'enhanced' | 'referral';
      baseCost?: string;
      premium?: string;
    }

    // Helper functions for decoding ENS registration data
    function extractRegistrationData(
      data: string,
      contractAddress: string
    ): ExtractedRegistrationData {
      const format = getContractFormat(contractAddress);
      logger.info(
        `Processing ${format.description} format for contract: ${contractAddress}`
      );

      switch (format.type) {
        case 'legacy':
          return extractLegacyFormatData(data);
        case 'enhanced':
          return extractEnhancedFormatData(data);
        case 'referral':
          return extractReferralFormatData(data);
        default:
          logger.warn(
            `Unknown contract format, defaulting to legacy for: ${contractAddress}`
          );
          return extractLegacyFormatData(data);
      }
    }

    function extractLegacyFormatData(data: string): ExtractedRegistrationData {
      try {
        const cleanData = data.slice(2); // Remove 0x prefix

        // Legacy format: [offset][cost][expires][stringLength][stringData]
        const costHex = cleanData.slice(64, 128); // Position 2
        const cost = BigInt('0x' + costHex).toString();

        // Extract ENS name with proper offset handling
        const nameOffset = parseInt(cleanData.slice(0, 64), 16) * 2;
        const nameLength = parseInt(
          cleanData.slice(nameOffset, nameOffset + 64),
          16
        );
        const nameHex = cleanData.slice(
          nameOffset + 64,
          nameOffset + 64 + nameLength * 2
        );
        const nameBuffer = Buffer.from(nameHex, 'hex');
        const ensName = nameBuffer.toString('utf8').replace(/\0/g, ''); // Remove null bytes

        return {
          ensName,
          cost,
          contractFormat: 'legacy',
        };
      } catch (error) {
        logger.error('Error extracting legacy format data:', error);
        return {
          ensName: 'unknown',
          cost: '0',
          contractFormat: 'legacy',
        };
      }
    }

    function extractEnhancedFormatData(
      data: string
    ): ExtractedRegistrationData {
      try {
        const cleanData = data.slice(2); // Remove 0x prefix

        // Enhanced format: [offset][baseCost][premium][expires][stringLength][stringData]
        const baseCostHex = cleanData.slice(64, 128); // Position 2
        const premiumHex = cleanData.slice(128, 192); // Position 3

        const baseCost = BigInt('0x' + baseCostHex);
        const premium = BigInt('0x' + premiumHex);
        const totalCost = baseCost + premium;

        // Extract ENS name with proper offset handling
        const nameOffset = parseInt(cleanData.slice(0, 64), 16) * 2;
        const nameLength = parseInt(
          cleanData.slice(nameOffset, nameOffset + 64),
          16
        );
        const nameHex = cleanData.slice(
          nameOffset + 64,
          nameOffset + 64 + nameLength * 2
        );
        const nameBuffer = Buffer.from(nameHex, 'hex');
        const ensName = nameBuffer.toString('utf8').replace(/\0/g, ''); // Remove null bytes

        return {
          ensName,
          cost: totalCost.toString(),
          contractFormat: 'enhanced',
          baseCost: baseCost.toString(),
          premium: premium.toString(),
        };
      } catch (error) {
        logger.error('Error extracting enhanced format data:', error);
        return {
          ensName: 'unknown',
          cost: '0',
          contractFormat: 'enhanced',
        };
      }
    }

    function extractReferralFormatData(
      data: string
    ): ExtractedRegistrationData {
      try {
        const cleanData = data.slice(2); // Remove 0x prefix

        // Referral format: [offset][baseCost][premium][expires][referrer][stringLength][stringData]
        const baseCostHex = cleanData.slice(64, 128); // Position 2
        const premiumHex = cleanData.slice(128, 192); // Position 3
        // Note: expires at position 4, referrer at position 5

        const baseCost = BigInt('0x' + baseCostHex);
        const premium = BigInt('0x' + premiumHex);
        const totalCost = baseCost + premium;

        // Extract ENS name with proper offset handling
        const nameOffset = parseInt(cleanData.slice(0, 64), 16) * 2;
        const nameLength = parseInt(
          cleanData.slice(nameOffset, nameOffset + 64),
          16
        );
        const nameHex = cleanData.slice(
          nameOffset + 64,
          nameOffset + 64 + nameLength * 2
        );
        const nameBuffer = Buffer.from(nameHex, 'hex');
        const ensName = nameBuffer.toString('utf8').replace(/\0/g, ''); // Remove null bytes

        return {
          ensName,
          cost: totalCost.toString(),
          contractFormat: 'referral',
          baseCost: baseCost.toString(),
          premium: premium.toString(),
        };
      } catch (error) {
        logger.error('Error extracting referral format data:', error);
        return {
          ensName: 'unknown',
          cost: '0',
          contractFormat: 'referral',
        };
      }
    }

    // QuickNode Sales Webhook - salesv2 (manual body capture for no content-type)
    app.post('/webhook/salesv2', (req, res) => {
      // Capture raw body manually since QuickNode doesn't send Content-Type
      let rawBody = Buffer.alloc(0);

      req.on('data', (chunk) => {
        rawBody = Buffer.concat([rawBody, chunk]);
      });

      req.on('end', async () => {
        try {
          logger.info('🚀 QuickNode Sales webhook received (salesv2)');

          if (!verifyMarketWebhook(req, res, rawBody, config.quicknode.salesWebhookSecret)) return;
          const grails = req.get('x-grails-delivery-id') !== undefined;

          // Handle the webhook data using manually captured rawBody
          let webhookData;

          // Check if body is empty
          if (rawBody.length === 0) {
            if (grails) return res.status(400).json({ success: false, error: 'Empty delivery' });
            logger.warn('⚠️ Webhook received with empty body');
            return res.status(200).json({
              success: true,
              message: 'Webhook received but body is empty',
              type: 'empty_body',
            });
          }

          // Handle potential gzip compression
          let processedBody: Buffer = rawBody;
          try {
            // Check if content is gzipped
            if (req.headers['content-encoding'] === 'gzip') {
              logger.info('🗜️ Decompressing gzipped content');
              const decompressed = gunzipSync(rawBody);
              processedBody = Buffer.from(decompressed);
            } else {
              // Try to detect gzip by magic bytes
              if (
                rawBody.length >= 2 &&
                rawBody[0] === 0x1f &&
                rawBody[1] === 0x8b
              ) {
                logger.info('🗜️ Detected gzip magic bytes, decompressing...');
                const decompressed = gunzipSync(rawBody);
                processedBody = Buffer.from(decompressed);
              }
            }
          } catch (gzipError: any) {
            logger.warn(
              '⚠️ Failed to decompress (not gzipped?):',
              gzipError.message
            );
            processedBody = rawBody;
          }

          // Convert buffer to string and then parse as JSON
          try {
            const bodyString = processedBody.toString('utf8');
            logger.debug('Full processed body string:', bodyString);

            // Try to parse as JSON
            webhookData = JSON.parse(bodyString);
            logger.info('📝 Successfully parsed body as JSON');
            logger.info(
              'Parsed webhook data:',
              JSON.stringify(webhookData, null, 2)
            );
          } catch (parseError: any) {
            logger.error('❌ Failed to parse body as JSON:', parseError);
            logger.error(
              'Full processed body content:',
              processedBody.toString('utf8')
            );
            return res.status(400).json({
              success: false,
              error: 'Invalid JSON in request body',
              rawBody: processedBody.toString('utf8'),
              parseError: parseError.message || 'Unknown parse error',
            });
          }

          // Check if we have orderFulfilled data
          if (
            !webhookData.orderFulfilled ||
            !Array.isArray(webhookData.orderFulfilled)
          ) {
            logger.warn('No orderFulfilled data found in webhook');
            if (grails) return res.status(400).json({ success: false, error: 'Expected orderFulfilled array' });
            return res.status(200).json({
              success: true,
              message: 'Webhook received but no orderFulfilled data to process',
              type: 'no_orders',
            });
          }

          // Process webhook data using QuickNodeSalesService
          const results =
            await quickNodeSalesService.processWebhookData(webhookData);

          const success = !grails || results.errors === 0;
          res.status(success ? 200 : 503).json({
            success,
            message: 'QuickNode sales webhook processed successfully',
            type: 'salesv2',
            results: {
              ordersReceived: webhookData.orderFulfilled.length,
              processed: results.processed,
              stored: results.stored,
              skipped: results.skipped,
              errors: results.errors,
            },
          });
        } catch (error: any) {
          logger.error('❌ QuickNode sales webhook error:');
          logger.error('Error message:', error.message || 'No error message');
          logger.error('Error stack:', error.stack || 'No stack trace');
          logger.error('Full error object:', JSON.stringify(error, null, 2));

          res.status(500).json({
            success: false,
            error: 'QuickNode sales webhook processing failed',
            message: error.message || 'Unknown error occurred',
            errorType: error.name || 'Unknown',
          });
        }
      });

      req.on('error', (err) => {
        logger.error('❌ QuickNode webhook request error:', err);
        res.status(500).json({
          success: false,
          error: 'Request error',
          message: err.message,
        });
      });
    });

    // QuickNode Registration Webhook — handles NameRegistered events (one delivery per block).
    //
    // ACK-FIRST PATTERN (same as renewals below): respond 200 once the payload is verified,
    // parsed and its payments valued, then enrich and store in the background. Enrichment is
    // sequential and OpenSea-rate-limited (1+ s per name), so a bulk-registration block takes
    // minutes. Synchronous processing of a 55-name block (26344128) outlasted QuickNode's
    // delivery timeout on every retry, and QuickNode disabled the stream.
    //
    // Background jobs run one at a time in delivery order, so a backfill burst cannot pile up
    // concurrent enrichment against OpenSea's rate limit, and rows are stored in chain order.
    let registrationQueue: Promise<void> = Promise.resolve();

    app.post('/webhook/quicknode-registrations', (req, res) => {
      // Capture raw body manually since QuickNode doesn't send Content-Type
      let rawBody = Buffer.alloc(0);

      req.on('data', (chunk) => {
        rawBody = Buffer.concat([rawBody, chunk]);
      });

      req.on('end', async () => {
        try {
          logger.info('🚀 QuickNode Registration webhook received');

          if (!verifyMarketWebhook(req, res, rawBody, config.quicknode.registrationsWebhookSecret)) return;
          const grails = req.get('x-grails-delivery-id') !== undefined;

          // Handle the webhook data using manually captured rawBody
          let webhookData;

          // Check if body is empty
          if (rawBody.length === 0) {
            if (grails) return res.status(400).json({ success: false, error: 'Empty delivery' });
            logger.warn('⚠️ Registration webhook received with empty body');
            return res.status(200).json({
              success: true,
              message: 'Registration webhook received but body is empty',
              type: 'empty_body',
            });
          }

          // Handle potential gzip compression
          let processedBody: Buffer = rawBody;
          try {
            // Check if content is gzipped
            if (req.headers['content-encoding'] === 'gzip') {
              logger.info('🗜️ Decompressing gzipped registration content');
              const decompressed = gunzipSync(rawBody);
              processedBody = Buffer.from(decompressed);
            } else {
              // Try to detect gzip by magic bytes
              if (
                rawBody.length >= 2 &&
                rawBody[0] === 0x1f &&
                rawBody[1] === 0x8b
              ) {
                logger.info(
                  '🗜️ Detected gzip magic bytes in registration data, decompressing...'
                );
                const decompressed = gunzipSync(rawBody);
                processedBody = Buffer.from(decompressed);
              }
            }
          } catch (gzipError: any) {
            logger.warn(
              '⚠️ Failed to decompress registration data (not gzipped?):',
              gzipError.message
            );
            processedBody = rawBody;
          }

          // Convert buffer to string and then parse as JSON
          try {
            const bodyString = processedBody.toString('utf8');
            logger.debug('📊 Full registration payload:', bodyString);

            // Try to parse as JSON
            webhookData = JSON.parse(bodyString);
            logger.info('✅ Successfully parsed registration body as JSON');
            logger.info(
              '📋 Parsed webhook data structure:',
              JSON.stringify({
                hasLogs: !!webhookData.logs,
                logsCount: webhookData.logs ? webhookData.logs.length : 0,
                hasBlock: !!webhookData.block,
              })
            );

            // Log detailed structure of logs for development
            if (webhookData.logs && webhookData.logs.length > 0) {
              logger.info(
                '🔍 First log sample:',
                JSON.stringify(webhookData.logs[0], null, 2)
              );
            }
          } catch (parseError: any) {
            logger.error(
              '❌ Failed to parse registration webhook data as JSON:',
              parseError.message
            );
            logger.info(
              'Raw registration data that failed to parse:',
              processedBody.toString('utf8')
            );
            return res.status(400).json({
              success: false,
              error: 'JSON parse error',
              message: parseError.message,
            });
          }

          if (!Array.isArray(webhookData?.nameRegistered)) {
            if (grails) return res.status(400).json({ success: false, error: 'Expected nameRegistered array' });
            logger.warn('No nameRegistered array found in registration webhook');
            return res.status(200).json({
              success: true,
              message: 'Webhook received but no nameRegistered data to process',
              type: 'no_registrations',
            });
          }
          const eventsReceived = webhookData.nameRegistered.length;

          // V2 costs need a real ETH/USD quote. Fail before the ACK so QuickNode retries a
          // quote outage. Events with deterministic payment errors are logged and dropped here
          // instead, since retrying the same block could never fix them.
          const payments =
            await quickNodeRegistrationService.prepareRegistrationPayments(
              webhookData
            );

          // Grails persists each transaction and retries it until the bot commits.
          // Any failed event, including a payment dropped above, answers 503.
          if (grails) {
            const results = await quickNodeRegistrationService.processRegistrations(webhookData, payments, 'grails');
            const success = results.errors === 0;
            return res.status(success ? 200 : 503).json({
              success,
              type: 'quicknode-registrations',
              results: { eventsReceived, ...results },
            });
          }

          res.status(200).json({
            success: true,
            message:
              'QuickNode registration webhook accepted for background processing',
            type: 'quicknode-registrations',
            results: { eventsReceived },
          });

          // Errors are logged, never re-thrown: the response has already been sent, and a
          // rejected link would stop every later delivery in the queue.
          registrationQueue = registrationQueue
            .then(() =>
              quickNodeRegistrationService.processRegistrations(
                webhookData,
                payments
              )
            )
            .then(
              (stats) =>
                logger.info(
                  '✅ QuickNode registration processing complete (background)',
                  stats
                ),
              (processingError) =>
                logger.error(
                  '❌ QuickNode registration background processing failed:',
                  processingError?.message || processingError
                )
            );
        } catch (error: any) {
          logger.error(
            '❌ Error processing QuickNode registration webhook:',
            error.message
          );
          if (!res.headersSent) {
            res.status(500).json({
              success: false,
              error: 'Webhook processing failed',
              message: error.message,
            });
          }
        }
      });

      req.on('error', (err) => {
        logger.error('❌ QuickNode registration webhook request error:', err);
        if (!res.headersSent) {
          res.status(500).json({
            success: false,
            error: 'Request error',
            message: err.message,
          });
        }
      });
    });

    // QuickNode Renewal Webhook — handles NameRenewed events from ENS Registrar Controllers.
    // Payload may contain events from MULTIPLE txs in one block (QuickNode delivers per block).
    // The service groups by tx_hash and does one batched INSERT per tx, so the statement-level
    // PostgreSQL trigger fires exactly one pg_notify('new_renewal_tx', txHash) per distinct tx.
    //
    // ACK-FIRST PATTERN: We respond 200 to QuickNode immediately after signature verification
    // and payload validation, then process in the background. Bulk-renewer txs can carry
    // 100+ names and each requires 3-5 enrichment HTTP calls; synchronous processing easily
    // exceeds QuickNode's ~30s delivery timeout, which causes them to retry the identical
    // payload — doubling load and feeding a retry loop.
    //
    // Belt-and-suspenders: a small in-memory recently-seen signature set short-circuits any
    // retry that does sneak in (e.g. one already in flight when we ACK'd). The DB layer also
    // dedupes via INSERT … ON CONFLICT DO NOTHING, so duplicate rows are impossible regardless.
    const RENEWAL_SIGNATURE_TTL_MS = 10 * 60 * 1000; // 10 min (QuickNode retries within seconds)
    const RENEWAL_SIGNATURE_MAX = 1000; // hard upper bound on memory use
    const recentRenewalSignatures = new Map<string, number>(); // signature -> expiresAt (ms)

    const seenRenewalSignature = (sig: string): boolean => {
      const expiresAt = recentRenewalSignatures.get(sig);
      if (expiresAt && expiresAt > Date.now()) return true;
      // Opportunistic eviction of one expired entry; cheaper than a full sweep per request.
      if (expiresAt) recentRenewalSignatures.delete(sig);
      return false;
    };

    const recordRenewalSignature = (sig: string): void => {
      // Map preserves insertion order, so we can evict the oldest in O(1) at the cap.
      if (recentRenewalSignatures.size >= RENEWAL_SIGNATURE_MAX) {
        const oldestKey = recentRenewalSignatures.keys().next().value;
        if (oldestKey !== undefined) recentRenewalSignatures.delete(oldestKey);
      }
      recentRenewalSignatures.set(sig, Date.now() + RENEWAL_SIGNATURE_TTL_MS);
    };

    app.post('/webhook/quicknode-renewals', (req, res) => {
      // Capture raw body manually since QuickNode doesn't send Content-Type
      let rawBody = Buffer.alloc(0);

      req.on('data', (chunk) => {
        rawBody = Buffer.concat([rawBody, chunk]);
      });

      req.on('end', async () => {
        try {
          logger.info('🚀 QuickNode Renewal webhook received');

          if (!verifyMarketWebhook(req, res, rawBody, config.quicknode.renewalsWebhookSecret)) return;
          const grails = req.get('x-grails-delivery-id') !== undefined;
          const qnSignature = req.get('x-qn-signature');

          // Empty body guard
          if (rawBody.length === 0) {
            if (grails) return res.status(400).json({ success: false, error: 'Empty delivery' });
            logger.warn('⚠️ Renewal webhook received with empty body');
            return res.status(200).json({
              success: true,
              message: 'Renewal webhook received but body is empty',
              type: 'empty_body',
            });
          }

          // Gzip handling
          let processedBody: Buffer = rawBody;
          try {
            if (req.headers['content-encoding'] === 'gzip') {
              logger.info('🗜️ Decompressing gzipped renewal content');
              const decompressed = gunzipSync(rawBody);
              processedBody = Buffer.from(decompressed);
            } else {
              if (
                rawBody.length >= 2 &&
                rawBody[0] === 0x1f &&
                rawBody[1] === 0x8b
              ) {
                logger.info(
                  '🗜️ Detected gzip magic bytes in renewal data, decompressing...'
                );
                const decompressed = gunzipSync(rawBody);
                processedBody = Buffer.from(decompressed);
              }
            }
          } catch (gzipError: any) {
            logger.warn(
              '⚠️ Failed to decompress renewal data (not gzipped?):',
              gzipError.message
            );
            processedBody = rawBody;
          }

          // Parse JSON
          let webhookData;
          try {
            const bodyString = processedBody.toString('utf8');
            logger.debug('📊 Full renewal payload:', bodyString);
            webhookData = JSON.parse(bodyString);
            logger.info('✅ Successfully parsed renewal body as JSON');
            logger.info(
              '📋 Parsed renewal data structure:',
              JSON.stringify({
                hasNameRenewed: !!webhookData.nameRenewed,
                nameRenewedCount: webhookData.nameRenewed
                  ? webhookData.nameRenewed.length
                  : 0,
              })
            );
          } catch (parseError: any) {
            logger.error(
              '❌ Failed to parse renewal webhook data as JSON:',
              parseError.message
            );
            logger.info(
              'Raw renewal data that failed to parse:',
              processedBody.toString('utf8')
            );
            return res.status(400).json({
              success: false,
              error: 'JSON parse error',
              message: parseError.message,
            });
          }

          // Validate expected payload shape
          if (
            !webhookData.nameRenewed ||
            !Array.isArray(webhookData.nameRenewed)
          ) {
            if (grails) return res.status(400).json({ success: false, error: 'Expected nameRenewed array' });
            logger.warn('No nameRenewed array found in renewal webhook');
            return res.status(200).json({
              success: true,
              message: 'Webhook received but no nameRenewed data to process',
              type: 'no_renewals',
            });
          }

          const eventsReceived = webhookData.nameRenewed.length;

          // Grails persists each transaction and retries it until the bot commits.
          if (grails) {
            const results = await quickNodeRenewalService.processRenewals(webhookData, undefined, { requireCompleteTx: true });
            const success = results.errors === 0;
            return res.status(success ? 200 : 503).json({ success, results: { eventsReceived, ...results } });
          }

          // Short-circuit retries of an identical signed payload that we've already
          // started processing. Cheap, in-memory, bounded.
          if (qnSignature && seenRenewalSignature(qnSignature)) {
            logger.warn(
              `♻️ QuickNode renewal webhook duplicate detected (sig=${qnSignature.slice(0, 12)}…), skipping reprocess`
            );
            return res.status(200).json({
              success: true,
              message:
                'QuickNode renewal webhook duplicate (signature already seen)',
              type: 'quicknode-renewals',
              duplicate: true,
              results: { eventsReceived },
            });
          }
          // V2 costs need a real ETH/USD quote for the existing ETH thresholds.
          // Fail before ACK/signature caching so QuickNode can retry a quote outage.
          // Reuse these payments in background enrichment to avoid a second quote.
          const renewalPayments =
            await quickNodeRenewalService.prepareRenewalPayments(webhookData);
          if (qnSignature) recordRenewalSignature(qnSignature);

          // ACK after payment validation so enrichment doesn't cause timeout retries.
          // Enrichment
          // for a bulk-renewer batch can take 30–60+ seconds, well past QuickNode's
          // ~30s delivery timeout.
          res.status(200).json({
            success: true,
            message:
              'QuickNode renewal webhook accepted for background processing',
            type: 'quicknode-renewals',
            results: { eventsReceived },
          });

          // Fire-and-forget: process in the background. Errors are logged; never
          // re-thrown (the response has already been sent).
          quickNodeRenewalService
            .processRenewals(webhookData, renewalPayments)
            .then((stats) => {
              logger.info(
                '✅ QuickNode renewal processing complete (background)',
                stats
              );
            })
            .catch((processingError) => {
              logger.error(
                '❌ QuickNode renewal background processing failed:',
                processingError?.message || processingError
              );
            });
        } catch (error: any) {
          logger.error(
            '❌ Error processing QuickNode renewal webhook:',
            error.message
          );
          if (!res.headersSent) {
            res.status(500).json({
              success: false,
              error: 'Webhook processing failed',
              message: error.message,
            });
          }
        }
      });

      req.on('error', (err) => {
        logger.error('❌ QuickNode renewal webhook request error:', err);
        if (!res.headersSent) {
          res.status(500).json({
            success: false,
            error: 'Request error',
            message: err.message,
          });
        }
      });
    });

    // API info endpoint
    app.get('/api', (req, res) => {
      res.json({
        message: 'ENS Sales Bot - API',
        version: '1.0.0',
        status: 'ready',
        endpoints: {
          health: '/health',
          testAlchemy: '/api/test-alchemy',
          stats: '/api/stats',
          unpostedSales: '/api/unposted-sales?limit=10',
        },
        webhooks: {
          salesv2: '/webhook/salesv2',
          quicknodeRegistrations: '/webhook/quicknode-registrations',
          quicknodeRenewals: '/webhook/quicknode-renewals',
        },
      });
    });

    // Start server
    const server = app.listen(config.port, async () => {
      logger.info(`Server running on port ${config.port}`);
      logger.info(`Environment: ${config.nodeEnv}`);
      logger.info(`Monitoring contracts: ${config.contracts.join(', ')}`);

      // Start database event service for real-time processing
      try {
        await databaseEventService.start();
        logger.info('🚀 Real-time database event processing started');
      } catch (error: any) {
        logger.error('Failed to start database event service:', error.message);
      }
    });

    // Graceful shutdown handling
    const shutdown = async (): Promise<void> => {
      logger.info('Shutting down gracefully...');

      // Stop database event service first
      await databaseEventService.stop();

      // Gracefully stop scheduler without persisting state (allows resume after restart)
      await schedulerService.gracefulShutdown();

      // Stop world time service
      worldTimeService.stop();

      server.close(() => {
        logger.info('HTTP server closed');
      });

      await databaseService.close();
      process.exit(0);
    };

    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  } catch (error) {
    logger.error('Failed to start application:', error);
    process.exit(1);
  }
}

// Start the application
startApplication();

# ENS Market Bot

An automated Twitter bot that monitors and tweets about Ethereum Name Service (ENS) domain sales, registrations, bids, and renewals with AI-generated market analysis.

## Features

- **Real-time ENS Monitoring**: Tracks sales, registrations, bids, and renewals for ENS domains
- **AI-Powered Insights**: Generates contextual market analysis using OpenAI GPT-5
- **Twitter Integration**: Automatically posts formatted tweets with generated images
- **Web Dashboard**: SIWE-authenticated admin interface for bot management
- **Multi-Source Data**: Aggregates data from Grails, OpenSea, Alchemy, and QuickNode
- **Portfolio Analysis**: Enriches transactions with buyer/seller portfolio data and trading patterns
- **Club Detection**: Identifies membership in ENS clubs (999 Club, 10k Club, etc.)
- **Bidding Intelligence**: Tracks bidding patterns and conviction signals
- **Renewal Tracking**: Monitors bulk renewals with per-tx aggregation and dynamic image generation

## Architecture

### Core Services

- **GrailsApiService**: Primary data source for ENS marketplace activity (aggregator)
- **OpenAIService**: Generates AI-powered market commentary
- **TwitterService**: Handles tweet posting and formatting
- **AlchemyService**: Provides portfolio and token balance data
- **OpenSeaService**: Fetches ENS holdings and metadata
- **ENSSubgraphService**: ENS subgraph powered by ENSNode for fast name resolution
- **DatabaseService**: PostgreSQL integration for state management
- **QuickNodeSales/Registration/RenewalService**: Webhook handlers for real-time events
- **BidsProcessingService**: Monitors and processes new bids
- **AIReplyService**: Generates contextual replies for transactions (sales, registrations, bids, renewals)

### Data Flow

1. **Webhook Reception**: Grails webhooks or QuickNode Streams send ENS sales, registrations, and renewals
2. **Event Processing**: Services enrich data with portfolio, history, and metadata
3. **AI Analysis**: OpenAI generates market insights from enriched context
4. **Tweet Generation**: Formatted tweets with images are created
5. **Publishing**: Automated posting to Twitter with rate limiting

## Prerequisites

- Node.js 18+
- PostgreSQL database
- Twitter API credentials (Premium+ for 1200 char replies)
- OpenAI API key (GPT-5-mini)
- A Grails webhook worker or QuickNode Streams for incoming blockchain events
- Alchemy API key
- Ethereum RPC provider

## Installation

```bash
# Clone repository
git clone <repository-url>
cd ens-market-bot

# Install dependencies
npm install

# Copy environment template
cp env.production.example .env

# Configure environment variables (see Configuration section)
nano .env

# Build TypeScript
npm run build

# Start application
npm start
```

## Configuration

Create a `.env` file with the following variables:

```bash
# Database (Required)
POSTGRES_URL=postgresql://user:password@host:5432/database

# Twitter API (Required)
TWITTER_API_KEY=your_twitter_api_key
TWITTER_API_SECRET=your_twitter_api_secret
TWITTER_ACCESS_TOKEN=your_twitter_access_token
TWITTER_ACCESS_TOKEN_SECRET=your_twitter_access_token_secret
TWITTER_CALLBACK_URL=https://your-domain.com/auth/twitter/callback

# AI features (optional for webhook ingestion)
OPENAI_API_KEY=your_openai_api_key
OPENROUTER_API_KEY=your_openrouter_api_key


# Shared webhook signing keys for the bot and sender
GRAILS_WEBHOOK_SECRET_SALES=your_sales_signing_key
GRAILS_WEBHOOK_SECRET_REGISTRATIONS=your_registration_signing_key
GRAILS_WEBHOOK_SECRET_RENEWALS=your_renewal_signing_key

# Alchemy (Required - for portfolio data and price lookups)
ALCHEMY_API_KEY=your_alchemy_api_key

# SIWE Authentication (Required for dashboard)
ADMIN_WHITELIST=0xYourAddress1,0xYourAddress2
SESSION_SECRET=your_secure_random_session_secret
SIWE_DOMAIN=your-domain.com

# In-house ENS Subgraph (Optional - falls back to public endpoint)
ENS_SUBGRAPH_PRIMARY_URL=https://your-subgraph-endpoint.com/subgraph

# Grails API (Optional - aggregator for ENS bid ingestion across marketplaces)
# Defaults to https://api.grails.app/api/v1/activity if unset.
# Set to empty string to explicitly disable bid ingestion entirely.
GRAILS_API_URL=https://api.grails.app/api/v1/activity

# Timezone (Recommended)
TZ=UTC
```

### Grails API (bid ingestion)

The bot ingests ENS bids from the [Grails API](https://api.grails.app), which aggregates offers across OpenSea, Blur, and other marketplaces. By default, `GRAILS_API_URL` defaults to the production endpoint (`https://api.grails.app/api/v1/activity`) so bid ingestion works out of the box. To disable bid ingestion entirely (e.g., for sales/registrations-only deployments), explicitly set `GRAILS_API_URL=` (empty string). The startup log will warn loudly when this is the case.

## Database Setup

The bot requires PostgreSQL with the following tables (auto-created on first run):

- `sales`: ENS sales transactions
- `registrations`: ENS registrations
- `bids`: ENS bid events
- `renewals`: ENS renewal events (one row per name, aggregated per-tx for tweets)
- `ai_replies`: AI-generated contextual replies (sales, registrations, bids, renewals)
- `rate_limits`: Twitter API rate limiting state
- `scheduler_state`: Cron job state management
- `api_toggle`: Feature flag control
- `sessions`: Web dashboard sessions

## Usage

### Starting the Bot

```bash
# Production
npm run build && npm start

# Development with auto-reload
npm run dev
```

### Running with the local Grails webhook worker

The bot serves HTTP on port 3000 by default. From the bot checkout, run `npm run db:local` to start its private development database (requires PostgreSQL server tools). On first setup, copy the printed `POSTGRES_URL` into the bot's `.env`. Run `npm run dev` and check [the bot health endpoint](http://localhost:3000/health).

With the `grails-webhooks` checkout alongside the bot, stop any previous local worker and run the following in a second terminal **from the bot checkout** (Node 22.18+ on macOS or Linux).

```bash
npm run webhooks:local
```

The local launcher scans Ethereum mainnet using the worker's `RPC_URL`, stores the queue and cursor in the bot's local PostgreSQL under `grails_webhooks`, and delivers to `http://localhost:<bot PORT>`. It supplies the three signing keys from the bot's environment. Set `GRAILS_WEBHOOK_SECRET_SALES`, `GRAILS_WEBHOOK_SECRET_REGISTRATIONS`, and `GRAILS_WEBHOOK_SECRET_RENEWALS` to your own random keys. Existing `QUICKNODE_SECRET_*` values are accepted for compatibility.

Run `npm run webhooks:local -- --status` from another terminal to see the next block to scan and job counts by kind and state. A fresh local cursor uses the worker's `START_BLOCK` if set, otherwise it starts at the confirmed head. Restarts resume the cursor. `LIVE_FROM_BLOCK` controls the first block eligible for delivery. Older matches stay captured.

The Database tab shows saved bot records from `public.processed_sales`, `public.ens_registrations`, and `public.ens_renewals` in the database selected by `POSTGRES_URL` (or `DATABASE_URL`). A worker job records a delivery attempt in `grails_webhooks.jobs`. If a job reports HTTP 401, check the signing keys and restart the worker after changing them. The development bot reloads its `.env` when run with `npm run dev`.

To consume the backend indexer's queue locally, use `SOURCE_MODE=grails npm run webhooks:local`. This mode uses the worker's configured database and requires the Grails indexer adapter to be installed and running with `GRAILS_MARKET_WEBHOOKS=true`. Use the same `SOURCE_MODE` when checking its status.

Each signed delivery uses the existing sales, registration, or renewal endpoint. Each endpoint requires its corresponding signing key and returns HTTP 503 when it is missing. The worker retries processing failures. The bot acknowledges Grails renewals after the entire transaction has been saved. Auto-posting defaults to off in a fresh bot database. ENSv2 stablecoin registrations and renewals need a working Alchemy ETH/USD quote.

### Web Dashboard

Access the admin dashboard at `http://localhost:3000` (or your deployed URL):

1. Connect wallet (MetaMask)
2. Sign SIWE message
3. Manage bot settings:
   - Enable/disable automated tweeting
   - Configure scheduler
   - Monitor recent transactions
   - View API health status

### API Endpoints

- `POST /webhook/salesv2`: QuickNode sales webhook
- `POST /webhook/quicknode-registrations`: QuickNode registrations webhook
- `POST /webhook/quicknode-renewals`: QuickNode renewals webhook
- `GET /health`: System health check
- `GET /api/database/sales`: Recent sales (authenticated)
- `GET /api/database/registrations`: Recent registrations (authenticated)
- `GET /api/database/bids`: Recent bids (authenticated)
- `GET /api/database/renewals`: Recent renewals grouped by tx (authenticated)
- `GET /api/renewal/tweet/generate/:txHash`: Preview renewal tweet (authenticated)
- `POST /api/renewal/tweet/send/:txHash`: Post renewal tweet (authenticated)

## Development

```bash
# Lint code
npm run lint

# Format code
npm run format

# Build TypeScript
npm run build

# Run in development mode
npm run dev
```

## Key Features in Detail

### AI-Generated Market Analysis

The bot uses a sophisticated AI pipeline to generate insights:

1. **Name Research**: Web search for context about the ENS name
2. **Data Enrichment**: Fetch buyer/seller portfolio, trading history, holdings
3. **Pattern Detection**: Identify collecting patterns, bidding behavior, market signals
4. **Context Building**: Assemble ~200k token LLM context with all relevant data
5. **Generation**: OpenAI GPT-5-mini generates 800-1000 character analysis

### Bid Activity Tracking

- Monitors bids across ENS Registry and Name Wrapper contracts
- Detects bidding patterns (spray and pray, targeted collecting, etc.)
- Analyzes wallet commitment and conviction signals
- Limits bid history to last 500 per user to prevent token overflow

### Portfolio Intelligence

- Fetches multi-chain portfolio data via Alchemy
- Tracks total portfolio value, major holdings, and cross-chain presence
- Handles portfolio timing correctly (pre-bid vs post-purchase)
- Uses portfolio context for wash trading detection and conviction signals

## Documentation

Additional technical documentation is available in the `docs/` folder:

- **[QuickNode Sales Stream Filter](docs/quicknode-sales-filter.md)** - Seaport OrderFulfilled event filter for ENS sales
- **[QuickNode Registration Stream Filter](docs/quicknode-registration-filter.md)** - NameRegistered event filter for ENS registrations
- **[QuickNode Renewal Stream Filter](docs/quicknode-renewal-filter.md)** - NameRenewed event filter for ENS renewals (bulk-renewal aware)

### ENSv2 registration and renewal ingestion

The bot supports the mainnet V2 `ETHRegistrar` and `ETHRenewerV1` alongside the
three V1 controllers. Addresses and event formats come from the official
[deployments](https://docs.ens.domains/learn/deployments/) and
[V2 registrar docs](https://docs.ens.domains/ensv2/eth-registrar/). The deployment
page currently describes mainnet V2 as prelaunch; V1 ingestion remains enabled.

Deploy the backend before replacing the registration and renewal **QuickNode
Streams filter functions** with the full code in the two documents above. Updating
this repository does not update hosted QuickNode filters. The backend applies an
idempotent migration at startup to retain each payment's token, raw amount,
decimal amount, and symbol. No new environment variables are required.

V2 payments use token base units (USDC has 6 decimals; DAI has 18), not ETH wei.
The stream forwards V2 payments without an ETH threshold; the bot converts them
for its existing posting thresholds and analytics. Stablecoins use the same $1
valuation as sales; ETH equivalents use the ingestion-time ETH/USD quote. A
missing quote fails conversion instead of using the emergency fixed ETH price.
Tweets preserve the paid currency, and mixed-currency totals are identified as
ETH equivalents. V1 wrapper synchronization logs are excluded from paid renewal
counts. V2 registry IDs and V1 NFT IDs are handled separately for metadata and
owner lookups.

Run `npm test` for offline ABI/filter, ingestion, payment, and storage/display
regressions, and `npm run build` for the TypeScript check.

### Tweet image fonts

NFT cards and profile labels use bundled fonts for Chinese, Japanese, Korean,
Thai, Hindi/Devanagari, Arabic, Hebrew, other major Indic scripts, and several
other writing systems. Accented Latin, Greek, and Cyrillic have a local fallback
too. Keep `assets/fonts` in deployments; Vercel includes it through `vercel.json`.
Only fonts needed by displayed names are embedded, and all are loaded before the
screenshot. Kana and Hangul also select Japanese/Korean localized CJK forms;
Han-only names retain the Chinese default because their language is ambiguous.
The coverage list, sources, and licenses are documented in
[assets/fonts/README.md](assets/fonts/README.md).

Run `IMAGE_FONT_BROWSER_TEST=1 node --test tests/image-fonts.test.cjs` to verify
actual glyph rendering with external requests blocked. Set
`PUPPETEER_EXECUTABLE_PATH` if Chrome is not in Puppeteer's cache. For a live artwork
preview, run `npm run image:test -- 孙宇晨.eth ภาษาไทย.eth हिन्दी.eth --type renewal`.

## Rate Limiting

The bot implements intelligent rate limiting:

- Twitter API: Respects Twitter's rate limits with exponential backoff
- External APIs: Rate-limited to prevent quota exhaustion
- Webhook processing: Queue-based with throttling

## Monitoring

The bot includes comprehensive logging:

- Transaction processing events
- API call success/failure
- Tweet posting status
- AI generation metrics
- Portfolio fetch timing
- Error tracking with context

## Security

- **SIWE Authentication**: Sign-In with Ethereum for dashboard access
- **Webhook Verification**: HMAC signature validation for QuickNode webhooks
- **Admin Whitelist**: Address-based access control
- **Rate Limiting**: Request throttling on all endpoints
- **Environment Secrets**: All credentials stored in environment variables
- **Helmet.js**: HTTP security headers
- **CORS Protection**: Configurable origin restrictions

## Contributing

Contributions are welcome! Please ensure:

- Code follows existing style (ESLint + Prettier)
- TypeScript types are properly defined
- Environment variables are documented
- Error handling is comprehensive

## License

MIT License - see [LICENSE](LICENSE) file for details

## Support

For issues, questions, or feature requests, please open a GitHub issue.

## Acknowledgments

- Built with TypeScript, Express, and OpenAI
- Uses Grails, OpenSea, Alchemy, and QuickNode APIs
- ENS infrastructure by ENS Labs
- Web3 libraries by viem and ethers


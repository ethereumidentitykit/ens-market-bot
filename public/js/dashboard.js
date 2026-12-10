// Dashboard JavaScript using Alpine.js
function dashboard() {
    // Keep extension objects outside Alpine's reactive state. Wallet methods must
    // run on the original provider, including when a signature is retried.
    const announcedWallets = new Map();
    const legacyIds = new WeakMap();
    let nextLegacyId = 0;
    let connectedProvider;
    let onAnnounce;
    let refreshWalletOptions;

    function listWallets() {
        const wallets = Array.from(announcedWallets.values());
        const injected = window.ethereum;
        const legacy = Array.isArray(injected?.providers) ? injected.providers : (wallets.length ? [] : [injected]);
        for (const [index, provider] of legacy.entries()) {
            if (typeof provider?.request !== 'function' || wallets.some(wallet => wallet.provider === provider)) continue;
            const name = provider.isCoinbaseWallet ? 'Coinbase Wallet' : provider.isRabby ? 'Rabby' :
                provider.isMetaMask ? 'MetaMask' : (legacy.length > 1 ? `Browser wallet ${index + 1}` : 'Wallet');
            if (!legacyIds.has(provider)) legacyIds.set(provider, `legacy:${++nextLegacyId}`);
            wallets.push({ id: legacyIds.get(provider), name, provider });
        }
        return wallets;
    }

    // Helper function to ensure credentials are always included
    async function fetchWithCredentials(url, options = {}) {
        // Support custom timeout (default: none, for long-running operations)
        const timeout = options.timeout;
        delete options.timeout; // Remove from options before passing to fetch
        
        const fetchPromise = fetch(url, {
            ...options,
            credentials: 'include', // Always include cookies for authentication
            headers: {
                'Content-Type': 'application/json',
                ...(options.headers || {})
            }
        });
        
        // If timeout specified, race against timeout
        if (timeout) {
            const timeoutPromise = new Promise((_, reject) =>
                setTimeout(() => reject(new Error(`Request timeout after ${timeout}ms`)), timeout)
            );
            return Promise.race([fetchPromise, timeoutPromise]);
        }
        
        return fetchPromise;
    }
    
    return {
        // Use the wrapped fetch for all API calls
        fetch: fetchWithCredentials,
        
        // Authentication State
        isAuthenticated: false,
        walletConnected: false,
        connectedAddress: null,
        connecting: false,
        signing: false,
        checking: true,
        authError: '',
        walletOptions: [],
        
        // View State
        currentView: 'classic', // 'classic' or 'database'
        databaseSubView: 'sales', // 'sales', 'registrations', or 'bids'
        
        // Master API Toggles
        apiToggles: {
            twitterEnabled: true,
            openaiEnabled: true,
            aiAutoPostingEnabled: false
        },
        
        // Price Tier Configuration
        priceTiers: {
            sales: {
                tier1: 5000,
                tier2: 10000,
                tier3: 40000
            },
            registrations: {
                tier1: 5000,
                tier2: 10000,
                tier3: 40000
            },
            bids: {
                tier1: 5000,
                tier2: 10000,
                tier3: 40000
            },
            renewals: {
                tier1: 5000,
                tier2: 10000,
                tier3: 40000
            }
        },
        
        // Auto-posting settings (transaction-specific)
        autoPostSettings: {
            enabled: false, // Global toggle
            sales: {
                enabled: true,
                minEthDefault: 0.1,
                minEth10kClub: 0.5,
                minEth999Club: 0.3,
                maxAgeHours: 1
            },
            registrations: {
                enabled: true,
                minEthDefault: 0.05,
                minEth10kClub: 0.2,
                minEth999Club: 0.1,
                maxAgeHours: 2
            },
            bids: {
                enabled: true,
                minEthDefault: 0.2,
                minEth10kClub: 1.0,
                minEth999Club: 0.5,
                maxAgeHours: 24
            },
            renewals: {
                enabled: true,
                minEthDefault: 0.1,
                maxAgeHours: 4
            }
        },
        
        // Tweet history
        tweetHistory: [],
        
        // State
        stats: {},
        recentSales: [],
        schedulerStatus: null,
        systemStatus: 'unknown',
        loading: false,
        processing: false,
        testing: false,
        schedulerLoading: false,
        
        // Twitter state
        twitterConfig: null,
        twitterRateLimit: null,
        twitterMessage: '',
        twitterMessageType: 'info',

        // New tweet generation state
        tweetType: 'sale', // 'sale', 'registration', or 'bid'
        unpostedSales: [],
        selectedSaleId: '',
        unpostedRegistrations: [],
        selectedRegistrationId: '',
        unpostedBids: [],
        selectedBidId: '',
        unpostedRenewals: [],
        selectedRenewalTxHash: '',
        generatedTweet: null,
        tweetBreakdown: null,
        tweetImageUrl: null,
        tweetGenerating: false,
        tweetSending: false,

        // Bid blacklist state
        bidBlacklist: [],
        newBlacklistName: '',
        blacklistLoading: false,

        // Address blacklist state (wallet-level filtering)
        addressBlacklist: [],
        newBlacklistAddress: '',
        addressBlacklistLoading: false,

        // Weekly Market Summary state (Phase 8 — Friday-cadence recap thread)
        // Single grouped object so the UI can reference `weeklySummary.X` and
        // we don't pollute the top-level state with ~10 separate flags.
        weeklySummary: {
            autoEnabled: false,           // is the Friday auto-post toggle on?
            serviceInjected: false,       // did index.ts wire the service into the scheduler?
            nextGenRunTime: null,         // ISO of next Friday 19:00 Madrid
            nextPostRunTime: null,        // ISO of next Friday 20:00 Madrid
            pending: null,                // current pending row (or null) — full preview
            history: [],                  // last N summaries
            loading: false,               // any fetch in flight
            generating: false,            // generate() in flight (long — 1-3 min)
            posting: false,               // post() in flight
            message: '',                  // inline status/error text
            messageType: 'success',       // 'success' | 'error'
        },

        // AI Replies state
        aiRepliesEnabled: false,
        openaiConfigured: false,
        aiRepliesGenerated: 0,
        aiReplyType: 'sale', // 'sale', 'registration', or 'bid'
        aiReplyTransactionId: '',
        postedSales: [],
        postedRegistrations: [],
        postedBids: [],
        postedRenewals: [],
        aiReplyRenewalTxHash: '',
        generatedAIReply: null,
        aiReplyGenerating: false,
        aiReplySending: false,
        aiReplyRedoNameResearch: false,
        aiReplyNameResearchPreview: null,
        aiReplyNameResearchLoading: false,
        aiReplyMessage: '',
        aiReplyMessageType: 'info',
        _aiReplyPollTimer: null,

        // Modal state
        selectedSale: null,
        selectedRegistration: null,
        selectedBid: null,

        get activeDatabaseView() {
            return {
                sales: this.databaseView,
                registrations: this.registrationsView,
                bids: this.bidsView,
                renewals: this.renewalsView
            }[this.databaseSubView];
        },

        openDatabase(view = this.databaseSubView) {
            this.currentView = 'database';
            this.databaseSubView = view;
            return this.activeDatabaseView.loadPage(1);
        },

        // Database viewer state
        databaseView: {
            data: null,
            loading: false,
            searchTerm: '',
            sortBy: 'blockNumber',
            sortOrder: 'desc',
            limit: 50,
            currentPage: 1,
            searchTimeout: null,
            ethFilter: 'all', // 'all', '0.1+', '0.5+', '1+', '5+', '10+'

            async loadPage(page) {
                this.loading = true;
                this.currentPage = page;
                
                try {
                    // Get a larger dataset to apply client-side filtering
                    const params = new URLSearchParams({
                        page: 1,
                        limit: '1000', // Get more data for client-side filtering
                        sortBy: this.sortBy,
                        sortOrder: this.sortOrder
                    });

                    if (this.searchTerm.trim()) {
                        params.append('search', this.searchTerm.trim());
                    }

                    const response = await fetch(`/api/database/sales?${params}`);
                    const result = await response.json();

                    if (result.success) {
                        let sales = result.data.sales;
                        
                        // Apply ETH filter
                        sales = this.applyEthFilter(sales);
                        
                        // Apply pagination to filtered results
                        const totalFiltered = sales.length;
                        const offset = (page - 1) * this.limit;
                        const paginatedSales = sales.slice(offset, offset + this.limit);
                        
                        // Update data structure
                        this.data = {
                            sales: paginatedSales,
                            stats: {
                                ...result.data.stats,
                                filteredResults: totalFiltered
                            },
                            pagination: {
                                page: page,
                                limit: this.limit,
                                total: totalFiltered,
                                totalPages: Math.ceil(totalFiltered / this.limit),
                                hasPrev: page > 1,
                                hasNext: page < Math.ceil(totalFiltered / this.limit)
                            }
                        };
                    } else {
                        console.error('Failed to load database data:', result.error);
                    }
                } catch (error) {
                    console.error('Error loading database data:', error);
                } finally {
                    this.loading = false;
                }
            },

            sort(field) {
                if (this.sortBy === field) {
                    this.sortOrder = this.sortOrder === 'asc' ? 'desc' : 'asc';
                } else {
                    this.sortBy = field;
                    this.sortOrder = field === 'blockNumber' || field === 'priceAmount' || field === 'id' ? 'desc' : 'asc';
                }
                this.loadPage(1);
            },

            searchDebounced() {
                clearTimeout(this.searchTimeout);
                this.searchTimeout = setTimeout(() => {
                    this.loadPage(1);
                }, 500);
            },

            setEthFilter(filter) {
                this.ethFilter = filter;
                this.loadPage(1);
            },

            applyEthFilter(sales) {
                if (this.ethFilter === 'all') {
                    return sales;
                }

                const threshold = parseFloat(this.ethFilter.replace('+', ''));
                return sales.filter(sale => parseFloat(sale.priceAmount) >= threshold);
            }
        },

        // ENS Registrations viewer state
        registrationsView: {
            data: null,
            loading: false,
            searchTerm: '',
            sortBy: 'blockNumber',
            sortOrder: 'desc',
            limit: 25,
            currentPage: 1,
            searchTimeout: null,
            error: null,

            async loadPage(page) {
                this.loading = true;
                this.currentPage = page;
                this.error = null;
                
                try {
                    const params = new URLSearchParams({
                        page: page,
                        limit: this.limit,
                        sortBy: this.sortBy,
                        sortOrder: this.sortOrder
                    });

                    if (this.searchTerm.trim()) {
                        params.append('search', this.searchTerm.trim());
                    }

                    const response = await fetch(`/api/database/registrations?${params}`);
                    
                    if (!response.ok) {
                        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
                    }
                    
                    const result = await response.json();

                    if (result.success) {
                        this.data = result.data;
                    } else {
                        this.error = result.error || 'Failed to load registrations';
                        this.data = null;
                    }
                } catch (error) {
                    this.error = error.message;
                    this.data = null;
                } finally {
                    this.loading = false;
                }
            },

            sort(field) {
                if (this.sortBy === field) {
                    this.sortOrder = this.sortOrder === 'asc' ? 'desc' : 'asc';
                } else {
                    this.sortBy = field;
                    this.sortOrder = field === 'blockNumber' || field === 'costEth' || field === 'id' ? 'desc' : 'asc';
                }
                this.loadPage(1);
            },

            searchDebounced() {
                clearTimeout(this.searchTimeout);
                this.searchTimeout = setTimeout(() => {
                    this.loadPage(1);
                }, 500);
            }
        },

        // ENS Bids viewer state
        bidsView: {
            data: null,
            loading: false,
            searchTerm: '',
            sortBy: 'createdAtApi',
            sortOrder: 'desc',
            currentPage: 1,
            searchTimeout: null,
            error: null,
            bids: [],
            totalBids: 0,
            totalPages: 1,
            marketplaceFilter: 'all', // 'all', 'opensea', 'x2y2', 'blur', etc.
            statusFilter: 'all', // 'all', 'active', 'expired'

            async loadPage(page) {
                this.loading = true;
                this.currentPage = page;
                this.error = null;
                
                try {
                    const params = new URLSearchParams({
                        page: page,
                        limit: '10',
                        sortBy: this.sortBy,
                        sortOrder: this.sortOrder
                    });

                    if (this.searchTerm.trim()) {
                        params.append('search', this.searchTerm.trim());
                    }

                    if (this.marketplaceFilter !== 'all') {
                        params.append('marketplace', this.marketplaceFilter);
                    }

                    if (this.statusFilter !== 'all') {
                        params.append('status', this.statusFilter);
                    }

                    const response = await fetch(`/api/admin/bids?${params}`);
                    if (response.ok) {
                        const data = await response.json();
                        this.bids = data.bids || [];
                        this.totalBids = data.total || 0;
                        this.totalPages = Math.ceil(this.totalBids / 10);
                        
                        // ENS names and images should already be resolved and stored during bid processing
                        // No live resolution needed in frontend
                        
                        this.data = data;
                    } else {
                        const errorData = await response.json().catch(() => ({}));
                        this.error = errorData.error || `HTTP ${response.status}: Failed to load bids`;
                    }
                } catch (error) {
                    this.error = `Network error: ${error.message}`;
                }
                
                this.loading = false;
            },

            sort(field) {
                if (this.sortBy === field) {
                    this.sortOrder = this.sortOrder === 'asc' ? 'desc' : 'asc';
                } else {
                    this.sortBy = field;
                    this.sortOrder = field === 'priceDecimal' || field === 'createdAtApi' || field === 'id' ? 'desc' : 'asc';
                }
                this.loadPage(1);
            },

            searchDebounced() {
                clearTimeout(this.searchTimeout);
                this.searchTimeout = setTimeout(() => {
                    this.loadPage(1);
                }, 500);
            },

            setMarketplaceFilter(marketplace) {
                this.marketplaceFilter = marketplace;
                this.loadPage(1);
            },

            setStatusFilter(status) {
                this.statusFilter = status;
                this.loadPage(1);
            }
        },

        // ENS Renewals viewer state (grouped by tx_hash)
        renewalsView: {
            data: null,
            loading: false,
            searchTerm: '',
            sortOrder: 'desc',
            limit: 25,
            currentPage: 1,
            searchTimeout: null,
            error: null,

            async loadPage(page) {
                this.loading = true;
                this.currentPage = page;
                this.error = null;

                try {
                    const params = new URLSearchParams({
                        page: page,
                        limit: this.limit,
                        sortOrder: this.sortOrder
                    });

                    if (this.searchTerm.trim()) {
                        params.append('search', this.searchTerm.trim());
                    }

                    const response = await fetch(`/api/database/renewals?${params}`);

                    if (!response.ok) {
                        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
                    }

                    const result = await response.json();

                    if (result.success) {
                        this.data = result.data;
                    } else {
                        this.error = result.error || 'Failed to load renewals';
                        this.data = null;
                    }
                } catch (error) {
                    this.error = error.message;
                    this.data = null;
                } finally {
                    this.loading = false;
                }
            },

            searchDebounced() {
                clearTimeout(this.searchTimeout);
                this.searchTimeout = setTimeout(() => {
                    this.loadPage(1);
                }, 500);
            }
        },

        // Helper function for relative time
        getRelativeTime(timestamp) {
            const now = new Date();
            const time = new Date(timestamp);
            const diffInSeconds = Math.floor((now - time) / 1000);

            if (diffInSeconds < 60) {
                return `${diffInSeconds} seconds ago`;
            } else if (diffInSeconds < 3600) {
                const minutes = Math.floor(diffInSeconds / 60);
                return `${minutes} minute${minutes !== 1 ? 's' : ''} ago`;
            } else if (diffInSeconds < 86400) {
                const hours = Math.floor(diffInSeconds / 3600);
                return `${hours} hour${hours !== 1 ? 's' : ''} ago`;
            } else if (diffInSeconds < 604800) {
                const days = Math.floor(diffInSeconds / 86400);
                return `${days} day${days !== 1 ? 's' : ''} ago`;
            } else {
                return time.toLocaleDateString();
            }
        },

        // Helper function for expiration time (future timestamps)
        getExpirationTime(timestamp) {
            const now = new Date();
            const time = new Date(timestamp);
            const diffInSeconds = Math.floor((time - now) / 1000);

            // If already expired (negative time)
            if (diffInSeconds < 0) {
                const expiredSeconds = Math.abs(diffInSeconds);
                if (expiredSeconds < 60) {
                    return `Expired ${expiredSeconds}s ago`;
                } else if (expiredSeconds < 3600) {
                    const minutes = Math.floor(expiredSeconds / 60);
                    return `Expired ${minutes}m ago`;
                } else if (expiredSeconds < 86400) {
                    const hours = Math.floor(expiredSeconds / 3600);
                    return `Expired ${hours}h ago`;
                } else {
                    const days = Math.floor(expiredSeconds / 86400);
                    return `Expired ${days}d ago`;
                }
            }

            // Still valid (positive time)
            if (diffInSeconds < 60) {
                return `Expires in ${diffInSeconds}s`;
            } else if (diffInSeconds < 3600) {
                const minutes = Math.floor(diffInSeconds / 60);
                return `Expires in ${minutes}m`;
            } else if (diffInSeconds < 86400) {
                const hours = Math.floor(diffInSeconds / 3600);
                return `Expires in ${hours}h`;
            } else if (diffInSeconds < 604800) {
                const days = Math.floor(diffInSeconds / 86400);
                return `Expires in ${days}d`;
            } else {
                const weeks = Math.floor(diffInSeconds / 604800);
                return `Expires in ${weeks}w`;
            }
        },

        // Initialize
        async init() {
            refreshWalletOptions = () => {
                this.walletOptions = listWallets().map(({ id, name }) => ({ id, name }));
            };
            onAnnounce = ({ detail }) => {
                const { info, provider } = detail || {};
                if (!info || typeof info.uuid !== 'string' || typeof info.name !== 'string' ||
                    !info.name.trim() || typeof provider?.request !== 'function' || announcedWallets.has(info.uuid)) return;
                announcedWallets.set(info.uuid, { id: `eip6963:${info.uuid}`, name: info.name, provider });
                refreshWalletOptions();
            };
            window.addEventListener('eip6963:announceProvider', onAnnounce);
            window.addEventListener('ethereum#initialized', refreshWalletOptions);
            window.dispatchEvent(new Event('eip6963:requestProvider'));
            refreshWalletOptions();
            // Check authentication status first
            await this.checkAuthStatus();
            
            // Only load dashboard data if authenticated
            if (this.isAuthenticated) {
                await this.loadDashboardData();
            }
        },

        destroy() {
            window.removeEventListener('eip6963:announceProvider', onAnnounce);
            window.removeEventListener('ethereum#initialized', refreshWalletOptions);
        },

        async checkAuthStatus() {
            this.checking = true;
            try {
                const response = await this.fetch('/api/siwe/me');
                if (!response.ok) throw new Error(`Session check failed (HTTP ${response.status})`);
                const result = await response.json();
                
                if (result.authenticated) {
                    this.isAuthenticated = true;
                    this.connectedAddress = result.address;
                    this.walletConnected = true;
                }
            } catch (error) {
                console.error('Auth status check failed:', error);
                this.authError = 'Could not check your session. You can try signing in again.';
            } finally {
                this.checking = false;
            }
        },

        async loadDashboardData() {
            await this.loadToggleStates();
            await this.loadAutoPostSettings();
            await this.loadPriceTiers();
            await this.loadBidBlacklist();
            await this.loadAddressBlacklist();
            await this.refreshData();
            await this.loadUnpostedSales();
            await this.loadUnpostedRegistrations();
            await this.loadUnpostedBids();
            await this.loadUnpostedRenewals();
            await this.loadContracts();
            await this.loadTweetHistory();
            await this.loadAIRepliesStatus();
            await this.loadWeeklySummary();
            await this.refreshPostedTransactions();
            
            // Initialize NoUISliders after data is loaded
            this.initializeSliders();
            
            // Auto-refresh every 30 seconds
            setInterval(() => {
                if (!this.loading && !this.processing) {
                    this.refreshData();
                    this.loadTweetHistory();
                }
            }, 30000);
        },

        // Load initial toggle states from backend
        async loadToggleStates() {
            try {
                const response = await fetch('/api/admin/toggle-status');
                if (response.ok) {
                    const data = await response.json();
                    this.apiToggles.twitterEnabled = data.twitterEnabled;
                    this.apiToggles.openaiEnabled = data.openaiEnabled;
                    this.autoPostSettings.enabled = data.autoPostingEnabled;
                    this.apiToggles.aiAutoPostingEnabled = data.aiAutoPostingEnabled;
                }
            } catch (error) {
                console.error('Failed to load toggle states:', error);
            }
        },

        // Load contracts from API
        async loadContracts() {
            try {
                const response = await fetch('/api/contracts');
                const result = await response.json();
                if (result.success) {
                    this.contracts = result.contracts;
                } else {
                    console.error('Failed to load contracts');
                }
            } catch (error) {
                console.error('Error loading contracts:', error);
                // Fallback to known contracts if API fails (should match contracts.ts)
                this.contracts = [
                    { address: '0x57f1887a8bf19b14fc0df6fd9b2acc9af147ea85', name: 'ENS OG Registry' },
                    { address: '0xD4416b13d2b3a9aBae7AcD5D6C2BbDBE25686401', name: 'ENS NameWrapper' }
                ];
            }
        },

        // Refresh all data
        async refreshData() {
            this.loading = true;
            try {
                await Promise.all([
                    this.loadStats(),
                    this.loadSchedulerStatus(),
                    this.checkSystemHealth(),
                    this.loadTwitterConfig(),
                    this.loadTwitterRateLimit()
                ]);
            } catch (error) {
                console.error('Failed to refresh data:', error);
                this.systemStatus = 'error';
            } finally {
                this.loading = false;
            }
        },

        // Load statistics and recent sales
        async loadStats() {
            try {
                const response = await fetch('/api/stats');
                const data = await response.json();
                
                if (data.success) {
                    this.stats = data.data;
                    this.recentSales = data.data.recentSales || [];
                } else {
                    throw new Error(data.error || 'Failed to load stats');
                }
            } catch (error) {
                console.error('Failed to load stats:', error);
                this.stats = {};
                this.recentSales = [];
            }
        },

        // Check system health
        async checkSystemHealth() {
            try {
                const response = await fetch('/health');
                const data = await response.json();
                
                if (data.status === 'healthy') {
                    this.systemStatus = 'healthy';
                } else {
                    this.systemStatus = 'warning';
                }
            } catch (error) {
                console.error('Health check failed:', error);
                this.systemStatus = 'error';
            }
        },

        // Show notification (simple implementation)
        showNotification(message, type = 'info') {
            // Create notification element
            const notification = document.createElement('div');
            notification.className = `fixed top-4 right-4 z-50 p-4 rounded-md shadow-lg max-w-sm fade-in ${
                type === 'success' ? 'bg-green-100 border border-green-400 text-green-700' :
                type === 'error' ? 'bg-red-100 border border-red-400 text-red-700' :
                'bg-blue-100 border border-blue-400 text-blue-700'
            }`;
            
            notification.innerHTML = `
                <div class="flex items-center">
                    <i class="fas ${
                        type === 'success' ? 'fa-check-circle' :
                        type === 'error' ? 'fa-exclamation-circle' :
                        'fa-info-circle'
                    } mr-2"></i>
                    <span class="text-sm font-medium">${message}</span>
                    <button onclick="this.parentElement.parentElement.remove()" class="ml-4 text-gray-400 hover:text-gray-600">
                        <i class="fas fa-times"></i>
                    </button>
                </div>
            `;
            
            document.body.appendChild(notification);
            
            // Auto-remove after 5 seconds
            setTimeout(() => {
                if (notification.parentElement) {
                    notification.remove();
                }
            }, 5000);
        },

        // Format timestamp for display
        formatTimestamp(timestamp) {
            if (!timestamp) return 'N/A';
            return new Date(timestamp).toLocaleString();
        },

        // Format ETH amount
        formatEth(amount) {
            if (!amount) return '0.0000';
            return parseFloat(amount).toFixed(4);
        },

        // Format address for display
        formatAddress(address) {
            if (!address) return 'N/A';
            return `${address.slice(0, 6)}...${address.slice(-4)}`;
        },

        // Load scheduler status
        async loadSchedulerStatus() {
            try {
                const response = await fetch('/api/scheduler/status');
                const data = await response.json();
                
                if (data.success) {
                    this.schedulerStatus = data.data;
                } else {
                    throw new Error(data.error || 'Failed to load scheduler status');
                }
            } catch (error) {
                console.error('Failed to load scheduler status:', error);
                this.schedulerStatus = null;
            }
        },

        // Toggle scheduler on/off
        async toggleScheduler() {
            this.schedulerLoading = true;
            
            try {
                const endpoint = this.schedulerStatus?.isRunning ? '/api/scheduler/stop' : '/api/scheduler/start';
                const response = await fetch(endpoint, { method: 'POST' });
                const data = await response.json();
                
                if (data.success) {
                    await this.loadSchedulerStatus();
                    this.showNotification(data.message, 'success');
                } else {
                    this.showNotification('Failed to toggle scheduler: ' + (data.error || 'Unknown error'), 'error');
                }
            } catch (error) {
                console.error('Failed to toggle scheduler:', error);
                this.showNotification('Network error while toggling scheduler', 'error');
            } finally {
                this.schedulerLoading = false;
            }
        },

        // Reset scheduler error counter
        async resetSchedulerErrors() {
            this.schedulerLoading = true;
            
            try {
                const response = await fetch('/api/scheduler/reset-errors', { method: 'POST' });
                const data = await response.json();
                
                if (data.success) {
                    await this.loadSchedulerStatus();
                    this.showNotification('Scheduler error counter reset', 'success');
                } else {
                    this.showNotification('Failed to reset errors: ' + (data.error || 'Unknown error'), 'error');
                }
            } catch (error) {
                console.error('Failed to reset scheduler errors:', error);
                this.showNotification('Network error while resetting errors', 'error');
            } finally {
                this.schedulerLoading = false;
            }
        },

        // Force stop scheduler (emergency stop)
        async forceStopScheduler() {
            if (!confirm('Are you sure you want to FORCE STOP the scheduler? This will immediately halt all automated processing.')) {
                return;
            }

            this.schedulerLoading = true;
            
            try {
                const response = await fetch('/api/scheduler/force-stop', { method: 'POST' });
                const data = await response.json();
                
                if (data.success) {
                    await this.loadSchedulerStatus();
                    this.showNotification(data.message, 'warning');
                } else {
                    this.showNotification('Failed to force stop scheduler: ' + (data.error || 'Unknown error'), 'error');
                }
            } catch (error) {
                console.error('Failed to force stop scheduler:', error);
                this.showNotification('Network error while force stopping scheduler', 'error');
            } finally {
                this.schedulerLoading = false;
            }
        },

        // Twitter Methods
        async loadTwitterConfig() {
            try {
                const response = await fetch('/api/twitter/config-status');
                const data = await response.json();
                if (data.success) {
                    this.twitterConfig = data.data;
                }
            } catch (error) {
                console.error('Failed to load Twitter config:', error);
            }
        },

        async loadTwitterRateLimit() {
            try {
                const response = await fetch('/api/twitter/rate-limit-status');
                const data = await response.json();
                if (data.success) {
                    this.twitterRateLimit = data.data;
                }
            } catch (error) {
                console.error('Failed to load Twitter rate limit:', error);
            }
        },

        async sendTestTweet() {
            if (!confirm('Send a test tweet with the latest unposted sale?')) {
                return;
            }

            this.processing = true;
            this.clearTwitterMessage();

            try {
                const response = await fetch('/api/twitter/send-test-tweet', {
                    method: 'POST'
                });
                const data = await response.json();

                if (data.success) {
                    this.showTwitterMessage(
                        `✅ Tweet posted successfully! Tweet ID: ${data.data.tweetId}`, 
                        'success'
                    );
                    // Refresh data to update counts
                    await this.refreshData();
                } else {
                    this.showTwitterMessage(
                        `❌ Failed to post tweet: ${data.error}`, 
                        'error'
                    );
                }
            } catch (error) {
                console.error('Failed to send test tweet:', error);
                this.showTwitterMessage('Network error while sending tweet', 'error');
            } finally {
                this.processing = false;
            }
        },

        async testTwitterConnection() {
            this.testing = true;
            this.clearTwitterMessage();

            try {
                const response = await fetch('/api/twitter/test');
                const data = await response.json();

                if (data.success) {
                    this.showTwitterMessage(
                        `✅ Twitter API connected! Authenticated as @${data.data.username}`, 
                        'success'
                    );
                } else {
                    this.showTwitterMessage(
                        `❌ Twitter API connection failed: ${data.error}`, 
                        'error'
                    );
                }
            } catch (error) {
                console.error('Failed to test Twitter connection:', error);
                this.showTwitterMessage('Network error while testing connection', 'error');
            } finally {
                this.testing = false;
            }
        },

        async refreshTwitterData() {
            this.loading = true;
            try {
                await Promise.all([
                    this.loadTwitterConfig(),
                    this.loadTwitterRateLimit()
                ]);
                this.showTwitterMessage('Twitter data refreshed', 'success');
            } catch (error) {
                console.error('Failed to refresh Twitter data:', error);
                this.showTwitterMessage('Failed to refresh Twitter data', 'error');
            } finally {
                this.loading = false;
            }
        },

        showTwitterMessage(message, type = 'info') {
            this.twitterMessage = message;
            this.twitterMessageType = type;
            
            // Auto-clear after 5 seconds
            setTimeout(() => {
                this.clearTwitterMessage();
            }, 5000);
        },

        clearTwitterMessage() {
            this.twitterMessage = '';
            this.twitterMessageType = 'info';
        },

        // New Tweet Generation Methods
        async loadUnpostedSales() {
            try {
                const response = await fetch('/api/unposted-sales?limit=500'); // Increased for testing
                const data = await response.json();
                
                if (data.success) {
                    this.unpostedSales = data.data;
                } else {
                    console.error('Failed to load unposted sales:', data.error);
                    this.unpostedSales = [];
                }
            } catch (error) {
                console.error('Failed to load unposted sales:', error);
                this.unpostedSales = [];
            }
        },

        async loadUnpostedRegistrations() {
            try {
                const response = await fetch('/api/unposted-registrations?limit=500'); // Increased for testing
                const data = await response.json();
                
                if (data.success) {
                    this.unpostedRegistrations = data.data;
                } else {
                    console.error('Failed to load unposted registrations:', data.error);
                    this.unpostedRegistrations = [];
                }
            } catch (error) {
                console.error('Failed to load unposted registrations:', error);
                this.unpostedRegistrations = [];
            }
        },

        async refreshUnpostedSales() {
            this.loading = true;
            try {
                await this.loadUnpostedSales();
                this.showTwitterMessage('Unposted sales refreshed', 'success');
            } catch (error) {
                console.error('Failed to refresh unposted sales:', error);
                this.showTwitterMessage('Failed to refresh sales list', 'error');
            } finally {
                this.loading = false;
            }
        },

        async refreshUnpostedRegistrations() {
            this.loading = true;
            try {
                await this.loadUnpostedRegistrations();
                this.showTwitterMessage('Unposted registrations refreshed', 'success');
            } catch (error) {
                console.error('Failed to refresh unposted registrations:', error);
                this.showTwitterMessage('Failed to refresh registrations list', 'error');
            } finally {
                this.loading = false;
            }
        },

        async loadUnpostedBids() {
            try {
                const response = await fetch('/api/unposted-bids?limit=500'); // Increased for testing
                const data = await response.json();
                
                if (data.success) {
                    this.unpostedBids = data.data;
                } else {
                    console.error('Failed to load unposted bids:', data.error);
                    this.unpostedBids = [];
                }
            } catch (error) {
                console.error('Failed to load unposted bids:', error);
                this.unpostedBids = [];
            }
        },

        async refreshUnpostedBids() {
            this.loading = true;
            try {
                await this.loadUnpostedBids();
                this.showTwitterMessage('Unposted bids refreshed', 'success');
            } catch (error) {
                console.error('Error refreshing unposted bids:', error);
                this.showTwitterMessage('Failed to refresh unposted bids', 'error');
            } finally {
                this.loading = false;
            }
        },

        async loadUnpostedRenewals() {
            try {
                const response = await fetch('/api/database/renewals?limit=100&page=1');
                const data = await response.json();
                if (data.success) {
                    this.unpostedRenewals = data.data?.renewals || [];
                } else {
                    this.unpostedRenewals = [];
                }
            } catch (error) {
                this.unpostedRenewals = [];
            }
        },

        async refreshUnpostedRenewals() {
            this.loading = true;
            try {
                await this.loadUnpostedRenewals();
                this.showTwitterMessage('Unposted renewals refreshed', 'success');
            } catch (error) {
                console.error('Error refreshing unposted renewals:', error);
                this.showTwitterMessage('Failed to refresh unposted renewals', 'error');
            } finally {
                this.loading = false;
            }
        },

        clearSelection() {
            this.selectedSaleId = '';
            this.selectedRegistrationId = '';
            this.selectedBidId = '';
            this.selectedRenewalTxHash = '';
        },
        
        // Price Tier Management
        async loadPriceTiers() {
            try {
                const response = await fetch('/api/price-tiers');
                if (response.ok) {
                    const data = await response.json();
                    
                    if (data.success && data.tiers) {
                        // Load tiers for each transaction type (including renewals)
                        ['sales', 'registrations', 'bids', 'renewals'].forEach(type => {
                            const typeTiers = data.tiers[type];
                            if (typeTiers && typeTiers.length >= 3) {
                                const tier1 = typeTiers.find(t => t.tierLevel === 1);
                                const tier2 = typeTiers.find(t => t.tierLevel === 2);
                                const tier3 = typeTiers.find(t => t.tierLevel === 3);
                                
                                if (tier1 && tier2 && tier3) {
                                    // Use maxUsd as the tier threshold
                                    this.priceTiers[type] = {
                                        tier1: tier1.maxUsd || 10000,
                                        tier2: tier2.maxUsd || 40000,
                                        tier3: tier3.maxUsd || 100000
                                    };
                                }
                            }
                        });
                    }
                }
            } catch (error) {
                console.error('Failed to load price tiers:', error);
            }
        },
        
        initializeSliders() {
            const self = this;
            
            // Initialize Sales Slider
            const salesSlider = document.getElementById('sales-slider');
            if (salesSlider && typeof noUiSlider !== 'undefined') {
                // Destroy existing slider if it exists
                if (salesSlider.noUiSlider) {
                    salesSlider.noUiSlider.destroy();
                }
                noUiSlider.create(salesSlider, {
                    start: [
                        this.priceTiers.sales.tier1,
                        this.priceTiers.sales.tier2,
                        this.priceTiers.sales.tier3
                    ],
                    connect: [true, true, true, true],
                    step: 500,
                    margin: 500, // Minimum $500 between handles
                    range: {
                        'min': 500,
                        'max': 200000
                    },
                    tooltips: [
                        { to: (value) => '$' + (value/1000).toFixed(0) + 'k' },
                        { to: (value) => '$' + (value/1000).toFixed(0) + 'k' },
                        { to: (value) => '$' + (value/1000).toFixed(0) + 'k' }
                    ]
                });
                
                salesSlider.noUiSlider.on('update', function(values) {
                    self.priceTiers.sales.tier1 = Math.round(values[0]);
                    self.priceTiers.sales.tier2 = Math.round(values[1]);
                    self.priceTiers.sales.tier3 = Math.round(values[2]);
                    self.$nextTick();
                });
            }
            
            // Initialize Registrations Slider
            const registrationsSlider = document.getElementById('registrations-slider');
            if (registrationsSlider && typeof noUiSlider !== 'undefined') {
                // Destroy existing slider if it exists
                if (registrationsSlider.noUiSlider) {
                    registrationsSlider.noUiSlider.destroy();
                }
                noUiSlider.create(registrationsSlider, {
                    start: [
                        this.priceTiers.registrations.tier1,
                        this.priceTiers.registrations.tier2,
                        this.priceTiers.registrations.tier3
                    ],
                    connect: [true, true, true, true],
                    step: 500,
                    margin: 500,
                    range: {
                        'min': 500,
                        'max': 200000
                    },
                    tooltips: [
                        { to: (value) => '$' + (value/1000).toFixed(0) + 'k' },
                        { to: (value) => '$' + (value/1000).toFixed(0) + 'k' },
                        { to: (value) => '$' + (value/1000).toFixed(0) + 'k' }
                    ]
                });
                
                registrationsSlider.noUiSlider.on('update', function(values) {
                    self.priceTiers.registrations.tier1 = Math.round(values[0]);
                    self.priceTiers.registrations.tier2 = Math.round(values[1]);
                    self.priceTiers.registrations.tier3 = Math.round(values[2]);
                    self.$nextTick();
                });
            }
            
            // Initialize Bids Slider
            const bidsSlider = document.getElementById('bids-slider');
            if (bidsSlider && typeof noUiSlider !== 'undefined') {
                noUiSlider.create(bidsSlider, {
                    start: [
                        this.priceTiers.bids.tier1,
                        this.priceTiers.bids.tier2,
                        this.priceTiers.bids.tier3
                    ],
                    connect: [true, true, true, true],
                    step: 500,
                    margin: 500,
                    range: {
                        'min': 500,
                        'max': 200000
                    },
                    tooltips: [
                        { to: (value) => '$' + (value/1000).toFixed(0) + 'k' },
                        { to: (value) => '$' + (value/1000).toFixed(0) + 'k' },
                        { to: (value) => '$' + (value/1000).toFixed(0) + 'k' }
                    ]
                });
                
                bidsSlider.noUiSlider.on('update', function(values) {
                    self.priceTiers.bids.tier1 = Math.round(values[0]);
                    self.priceTiers.bids.tier2 = Math.round(values[1]);
                    self.priceTiers.bids.tier3 = Math.round(values[2]);
                    self.$nextTick();
                });
            }

            // Renewals slider
            const renewalsSlider = document.getElementById('renewals-slider');
            if (renewalsSlider && typeof noUiSlider !== 'undefined') {
                noUiSlider.create(renewalsSlider, {
                    start: [
                        this.priceTiers.renewals.tier1,
                        this.priceTiers.renewals.tier2,
                        this.priceTiers.renewals.tier3
                    ],
                    connect: [true, true, true, true],
                    step: 500,
                    margin: 500,
                    range: {
                        'min': 500,
                        'max': 200000
                    },
                    tooltips: [
                        { to: (value) => '$' + (value/1000).toFixed(0) + 'k' },
                        { to: (value) => '$' + (value/1000).toFixed(0) + 'k' },
                        { to: (value) => '$' + (value/1000).toFixed(0) + 'k' }
                    ]
                });
                
                renewalsSlider.noUiSlider.on('update', function(values) {
                    self.priceTiers.renewals.tier1 = Math.round(values[0]);
                    self.priceTiers.renewals.tier2 = Math.round(values[1]);
                    self.priceTiers.renewals.tier3 = Math.round(values[2]);
                    self.$nextTick();
                });
            }
        },
        
        async savePriceTiers(type) {
            this.loading = true;
            try {
                const tiers = this.priceTiers[type];
                
                // Update all 4 tiers for this specific transaction type
                const updates = [
                    { level: 1, min: 0, max: tiers.tier1 },
                    { level: 2, min: tiers.tier1, max: tiers.tier2 },
                    { level: 3, min: tiers.tier2, max: tiers.tier3 },
                    { level: 4, min: tiers.tier3, max: null }
                ];
                
                // Send updates to server with transaction type
                const response = await fetch('/api/price-tiers/update', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ 
                        type: type,  // Include the transaction type
                        tiers: updates 
                    })
                });
                
                if (response.ok) {
                    this.showNotification(`${type.charAt(0).toUpperCase() + type.slice(1)} image tiers saved successfully!`, 'success');
                } else {
                    throw new Error('Failed to save price tiers');
                }
            } catch (error) {
                console.error('Error saving price tiers:', error);
                this.showNotification('Failed to save price tiers', 'error');
            } finally {
                this.loading = false;
            }
        },

        clearTweetPreview() {
            this.generatedTweet = null;
            this.tweetBreakdown = null;
            this.tweetImageUrl = null;
        },

        async generateTweetPost() {
            let selectedId, itemType, endpoint;
            
            if (this.tweetType === 'sale') {
                selectedId = this.selectedSaleId;
                itemType = 'sale';
                endpoint = `/api/tweet/generate/${selectedId}`;
            } else if (this.tweetType === 'registration') {
                selectedId = this.selectedRegistrationId;
                itemType = 'registration';
                endpoint = `/api/registration/tweet/generate/${selectedId}`;
            } else if (this.tweetType === 'bid') {
                selectedId = this.selectedBidId;
                itemType = 'bid';
                endpoint = `/api/bid/tweet/generate/${selectedId}`;
            } else if (this.tweetType === 'renewal') {
                selectedId = this.selectedRenewalTxHash;
                itemType = 'renewal';
                endpoint = `/api/renewal/tweet/generate/${selectedId}`;
            }
            
            if (!selectedId) {
                this.showTwitterMessage(`Please select a ${itemType} first`, 'error');
                return;
            }

            this.tweetGenerating = true;
            this.clearTwitterMessage();
            this.clearTweetPreview();

            try {
                    
                const response = await fetch(endpoint);
                const data = await response.json();

                if (data.success) {
                    this.generatedTweet = data.data.tweet;
                    this.tweetBreakdown = data.data.breakdown;
                    this.tweetImageUrl = data.data.imageUrl;
                    
                    if (data.data.tweet.isValid) {
                        const imageMsg = data.data.hasImage ? ' with image' : '';
                        this.showTwitterMessage(`${itemType} tweet generated successfully${imageMsg}!`, 'success');
                    } else {
                        this.showTwitterMessage(`${itemType} tweet generated but has validation issues`, 'warning');
                    }
                } else {
                    this.showTwitterMessage(`Failed to generate ${itemType} tweet: ${data.error}`, 'error');
                }
            } catch (error) {
                console.error(`Failed to generate ${itemType} tweet:`, error);
                this.showTwitterMessage(`Network error while generating ${itemType} tweet`, 'error');
            } finally {
                this.tweetGenerating = false;
            }
        },

        async sendTweetPost() {
            let selectedId, itemType, endpoint;
            
            if (this.tweetType === 'sale') {
                selectedId = this.selectedSaleId;
                itemType = 'sale';
                endpoint = `/api/tweet/send/${selectedId}`;
            } else if (this.tweetType === 'registration') {
                selectedId = this.selectedRegistrationId;
                itemType = 'registration';
                endpoint = `/api/registration/tweet/send/${selectedId}`;
            } else if (this.tweetType === 'bid') {
                selectedId = this.selectedBidId;
                itemType = 'bid';
                endpoint = `/api/bid/tweet/send/${selectedId}`;
            } else if (this.tweetType === 'renewal') {
                selectedId = this.selectedRenewalTxHash;
                itemType = 'renewal';
                endpoint = `/api/renewal/tweet/send/${selectedId}`;
            }
            
            if (!selectedId) {
                this.showTwitterMessage(`No ${itemType} selected`, 'error');
                return;
            }

            if (!this.generatedTweet?.isValid) {
                this.showTwitterMessage('Cannot send invalid tweet', 'error');
                return;
            }

            if (!confirm(`Send this ${itemType} tweet? This will consume one API call from your daily limit.`)) {
                return;
            }

            this.tweetSending = true;
            this.clearTwitterMessage();

            try {
                    
                const response = await fetch(endpoint, {
                    method: 'POST'
                });
                const data = await response.json();

                if (data.success) {
                    this.showTwitterMessage(
                        `✅ ${itemType} tweet posted successfully! Tweet ID: ${data.data.tweetId}`, 
                        'success'
                    );
                    
                    // Clear the preview and refresh data
                    this.clearTweetPreview();
                    this.clearSelection();
                    await Promise.all([
                        this.refreshData(),
                        this.tweetType === 'sale' ? this.loadUnpostedSales() : 
                        this.tweetType === 'registration' ? this.loadUnpostedRegistrations() :
                        this.loadUnpostedBids()
                    ]);
                } else {
                    this.showTwitterMessage(
                        `❌ Failed to post ${itemType} tweet: ${data.error}`, 
                        'error'
                    );
                }
            } catch (error) {
                console.error(`Failed to send ${itemType} tweet:`, error);
                this.showTwitterMessage(`Network error while sending ${itemType} tweet`, 'error');
            } finally {
                this.tweetSending = false;
            }
        },

        // Time calculation function
        getTimeAgo(timestamp) {
            if (!timestamp) return 'Unknown';
            
            const now = new Date();
            const created = new Date(timestamp);
            const diffMs = now - created;
            
            const diffMinutes = Math.floor(diffMs / (1000 * 60));
            const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
            const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
            
            if (diffMinutes < 60) {
                return diffMinutes === 0 ? 'Just now' : `${diffMinutes}m ago`;
            } else if (diffHours < 24) {
                return `${diffHours}h ago`;
            } else if (diffDays < 30) {
                return `${diffDays}d ago`;
            } else {
                const diffMonths = Math.floor(diffDays / 30);
                return `${diffMonths}mo ago`;
            }
        },

        // Modal functions
        openSaleModal(sale) {
            this.selectedSale = sale;
        },

        closeSaleModal() {
            this.selectedSale = null;
        },

        openRegistrationModal(registration) {
            this.selectedRegistration = registration;
        },

        openBidModal(bid) {
            this.selectedBid = bid;
        },

        isNameBlocked(name) {
            if (!name) return false;
            return this.bidBlacklist.includes(name);
        },

        isAddressBlocked(address) {
            if (!address) return false;
            const lower = address.toLowerCase();
            return this.addressBlacklist.some(a => a.toLowerCase() === lower);
        },

        // Modal block helpers - add name to bid blacklist
        async addToBlacklistFromModal(name) {
            if (!name) return;
            if (!confirm(`Block name "${name}"?\n\nThis will prevent bids, sales, and registrations for this name from being tweeted.`)) return;
            try {
                const response = await this.fetch('/api/admin/bid-blacklist', {
                    method: 'POST',
                    body: JSON.stringify({ names: [name] })
                });
                if (response.ok) {
                    const data = await response.json();
                    this.bidBlacklist = data.blacklist || [];
                    this.showMessage(`Blocked name "${name}"`, 'success');
                } else {
                    this.showMessage('Failed to block name', 'error');
                }
            } catch (error) {
                console.error('Failed to block name:', error);
                this.showMessage('Failed to block name', 'error');
            }
        },

        // Modal block helpers - add address to address blacklist
        async addToAddressBlacklistFromModal(address) {
            if (!address) return;
            const truncated = address.slice(0, 6) + '...' + address.slice(-4);
            if (!confirm(`Block address ${truncated}?\n\nThis will prevent all sales and bids involving this wallet from being tweeted.`)) return;
            try {
                const response = await this.fetch('/api/admin/address-blacklist', {
                    method: 'POST',
                    body: JSON.stringify({ addresses: [address] })
                });
                if (response.ok) {
                    const data = await response.json();
                    this.addressBlacklist = data.blacklist || [];
                    this.showMessage(`Blocked address ${truncated}`, 'success');
                } else {
                    this.showMessage('Failed to block address', 'error');
                }
            } catch (error) {
                console.error('Failed to block address:', error);
                this.showMessage('Failed to block address', 'error');
            }
        },

        // Master API Toggle Functions
        async toggleTwitterAPI() {
            try {
                this.loading = true;
                const response = await fetch('/api/admin/toggle-twitter', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ enabled: !this.apiToggles.twitterEnabled })
                });
                
                if (response.ok) {
                    this.apiToggles.twitterEnabled = !this.apiToggles.twitterEnabled;
                    
                    // Disable auto-posting if Twitter API is disabled
                    if (!this.apiToggles.twitterEnabled && this.autoPostSettings.enabled) {
                        this.autoPostSettings.enabled = false;
                    }
                    
                    this.showMessage(
                        `Twitter API ${this.apiToggles.twitterEnabled ? 'enabled' : 'disabled'}`,
                        'success'
                    );
                } else {
                    throw new Error('Failed to toggle Twitter API');
                }
            } catch (error) {
                console.error('Toggle Twitter API error:', error);
                this.showMessage('Failed to toggle Twitter API', 'error');
            } finally {
                this.loading = false;
            }
        },


        async toggleOpenAIAPI() {
            try {
                this.loading = true;
                const response = await fetch('/api/admin/toggle-openai', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ enabled: !this.apiToggles.openaiEnabled })
                });
                
                if (response.ok) {
                    this.apiToggles.openaiEnabled = !this.apiToggles.openaiEnabled;
                    this.showMessage(
                        `OpenAI API ${this.apiToggles.openaiEnabled ? 'enabled' : 'disabled'}`,
                        'success'
                    );
                } else {
                    throw new Error('Failed to toggle OpenAI API');
                }
            } catch (error) {
                console.error('Toggle OpenAI API error:', error);
                this.showMessage('Failed to toggle OpenAI API', 'error');
            } finally {
                this.loading = false;
            }
        },

        async toggleAutoPosting() {
            try {
                this.loading = true;
                const newState = !this.autoPostSettings.enabled;
                
                const response = await fetch('/api/admin/toggle-auto-posting', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ enabled: newState })
                });
                
                if (response.ok) {
                    this.autoPostSettings.enabled = newState;
                    this.showMessage(
                        `Event auto-posting ${newState ? 'enabled' : 'disabled'}`,
                        'success'
                    );
                } else {
                    throw new Error('Failed to toggle event auto-posting');
                }
            } catch (error) {
                console.error('Toggle auto-posting error:', error);
                this.showMessage('Failed to toggle event auto-posting', 'error');
            } finally {
                this.loading = false;
            }
        },

        async toggleAIAutoPosting() {
            try {
                this.loading = true;
                const newState = !this.apiToggles.aiAutoPostingEnabled;
                
                const response = await fetch('/api/admin/toggle-ai-auto-posting', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ enabled: newState })
                });
                
                if (response.ok) {
                    this.apiToggles.aiAutoPostingEnabled = newState;
                    this.showMessage(
                        `AI auto-posting ${newState ? 'enabled' : 'disabled'}`,
                        'success'
                    );
                } else {
                    const data = await response.json();
                    throw new Error(data.error || 'Failed to toggle AI auto-posting');
                }
            } catch (error) {
                console.error('Toggle AI auto-posting error:', error);
                this.showMessage(error.message || 'Failed to toggle AI auto-posting', 'error');
            } finally {
                this.loading = false;
            }
        },

        // Load tweet history
        async loadTweetHistory() {
            try {
                const response = await fetch('/api/twitter/history');
                if (response.ok) {
                    const data = await response.json();
                    this.tweetHistory = data.success ? data.data.tweets : [];
                }
            } catch (error) {
                console.error('Failed to load tweet history:', error);
                this.tweetHistory = [];
            }
        },

        // Load auto-post settings from backend
        async loadAutoPostSettings() {
            try {
                console.log('Loading auto-post settings...');
                const response = await fetch('/api/admin/autopost-settings');
                if (response.ok) {
                    const data = await response.json();
                    console.log('Loaded settings response:', data);
                    if (data.success) {
                        // Update transaction-specific settings (renewals may not have
                        // club-tier fields — merge with defaults to keep the UI happy)
                        this.autoPostSettings = {
                            ...this.autoPostSettings,
                            sales: data.settings.sales,
                            registrations: data.settings.registrations,
                            bids: data.settings.bids,
                            renewals: {
                                ...this.autoPostSettings.renewals,
                                ...(data.settings.renewals || {})
                            }
                        };
                        console.log('Updated autoPostSettings:', this.autoPostSettings);
                    }
                } else {
                    console.error('Failed to load settings, status:', response.status);
                }
            } catch (error) {
                console.error('Failed to load auto-post settings:', error);
            }
        },

        // Save transaction-specific auto-post settings to backend
        async saveTransactionAutoPostSettings(transactionType) {
            try {
                console.log(`Saving ${transactionType} auto-post settings:`, this.autoPostSettings[transactionType]);
                
                const response = await fetch('/api/admin/autopost-settings', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        transactionType: transactionType,
                        settings: this.autoPostSettings[transactionType]
                    })
                });
                
                if (response.ok) {
                    const result = await response.json();
                    console.log(`${transactionType} auto-post settings saved successfully:`, result);
                    this.showMessage(`${transactionType.charAt(0).toUpperCase() + transactionType.slice(1)} settings saved!`, 'success');
                } else {
                    const error = await response.text();
                    console.error(`Failed to save ${transactionType} auto-post settings:`, error);
                    this.showMessage(`Failed to save ${transactionType} settings`, 'error');
                }
            } catch (error) {
                console.error(`Error saving ${transactionType} auto-post settings:`, error);
                this.showMessage(`Error saving ${transactionType} settings`, 'error');
            }
        },

        // Toggle individual transaction type auto-posting
        async toggleTransactionAutoPost(transactionType) {
            try {
                this.loading = true;
                const currentState = this.autoPostSettings[transactionType].enabled;
                const newState = !currentState;
                
                // Update local state
                this.autoPostSettings[transactionType].enabled = newState;
                
                // Save to backend
                await this.saveTransactionAutoPostSettings(transactionType);
                
                this.showMessage(
                    `${transactionType.charAt(0).toUpperCase() + transactionType.slice(1)} auto-posting ${newState ? 'enabled' : 'disabled'}`,
                    'success'
                );
            } catch (error) {
                // Revert on error
                this.autoPostSettings[transactionType].enabled = !this.autoPostSettings[transactionType].enabled;
                console.error(`Toggle ${transactionType} auto-posting error:`, error);
                this.showMessage(`Failed to toggle ${transactionType} auto-posting`, 'error');
            } finally {
                this.loading = false;
            }
        },

        // Bid Blacklist Methods
        async loadBidBlacklist() {
            try {
                const response = await this.fetch('/api/admin/bid-blacklist');
                if (response.ok) {
                    const data = await response.json();
                    this.bidBlacklist = data.blacklist || [];
                }
            } catch (error) {
                console.error('Failed to load bid blacklist:', error);
            }
        },

        async addToBlacklist() {
            const name = this.newBlacklistName.trim();
            if (!name) return;
            if (!confirm(`Block name "${name}"?\n\nThis will prevent bids, sales, and registrations for this name from being tweeted.`)) return;

            this.blacklistLoading = true;
            try {
                const response = await this.fetch('/api/admin/bid-blacklist', {
                    method: 'POST',
                    body: JSON.stringify({ names: [name] })
                });

                if (response.ok) {
                    const data = await response.json();
                    this.bidBlacklist = data.blacklist || [];
                    this.newBlacklistName = '';
                    this.showMessage(`Added "${name}" to blacklist`, 'success');
                } else {
                    this.showMessage('Failed to add to blacklist', 'error');
                }
            } catch (error) {
                console.error('Failed to add to blacklist:', error);
                this.showMessage('Failed to add to blacklist', 'error');
            } finally {
                this.blacklistLoading = false;
            }
        },

        async removeFromBlacklist(name) {
            if (!confirm(`Unblock name "${name}"?`)) return;
            this.blacklistLoading = true;
            try {
                const response = await this.fetch('/api/admin/bid-blacklist', {
                    method: 'DELETE',
                    body: JSON.stringify({ name })
                });

                if (response.ok) {
                    const data = await response.json();
                    this.bidBlacklist = data.blacklist || [];
                    this.showMessage(`Removed "${name}" from blacklist`, 'success');
                } else {
                    this.showMessage('Failed to remove from blacklist', 'error');
                }
            } catch (error) {
                console.error('Failed to remove from blacklist:', error);
                this.showMessage('Failed to remove from blacklist', 'error');
            } finally {
                this.blacklistLoading = false;
            }
        },

        // Address Blacklist Methods (wallet-level filtering)
        async loadAddressBlacklist() {
            try {
                const response = await this.fetch('/api/admin/address-blacklist');
                if (response.ok) {
                    const data = await response.json();
                    this.addressBlacklist = data.blacklist || [];
                }
            } catch (error) {
                console.error('Failed to load address blacklist:', error);
            }
        },

        async addToAddressBlacklist() {
            const address = this.newBlacklistAddress.trim();
            if (!address) return;
            const truncatedAddr = address.slice(0, 6) + '...' + address.slice(-4);
            if (!confirm(`Block address ${truncatedAddr}?\n\nThis will prevent all sales and bids involving this wallet from being tweeted.`)) return;

            this.addressBlacklistLoading = true;
            try {
                const response = await this.fetch('/api/admin/address-blacklist', {
                    method: 'POST',
                    body: JSON.stringify({ addresses: [address] })
                });

                if (response.ok) {
                    const data = await response.json();
                    this.addressBlacklist = data.blacklist || [];
                    this.newBlacklistAddress = '';
                    const truncated = address.slice(0, 6) + '...' + address.slice(-4);
                    this.showMessage(`Added ${truncated} to address blacklist`, 'success');
                } else {
                    this.showMessage('Failed to add to address blacklist', 'error');
                }
            } catch (error) {
                console.error('Failed to add to address blacklist:', error);
                this.showMessage('Failed to add to address blacklist', 'error');
            } finally {
                this.addressBlacklistLoading = false;
            }
        },

        async removeFromAddressBlacklist(address) {
            const truncated = address.slice(0, 6) + '...' + address.slice(-4);
            if (!confirm(`Unblock address ${truncated}?`)) return;
            this.addressBlacklistLoading = true;
            try {
                const response = await this.fetch('/api/admin/address-blacklist', {
                    method: 'DELETE',
                    body: JSON.stringify({ address })
                });

                if (response.ok) {
                    const data = await response.json();
                    this.addressBlacklist = data.blacklist || [];
                    const truncated = address.slice(0, 6) + '...' + address.slice(-4);
                    this.showMessage(`Removed ${truncated} from address blacklist`, 'success');
                } else {
                    this.showMessage('Failed to remove from address blacklist', 'error');
                }
            } catch (error) {
                console.error('Failed to remove from address blacklist:', error);
                this.showMessage('Failed to remove from address blacklist', 'error');
            } finally {
                this.addressBlacklistLoading = false;
            }
        },

        // Helper function to show messages
        showMessage(text, type = 'info') {
            // You can implement this to show notifications
            console.log(`${type.toUpperCase()}: ${text}`);
        },

        // SIWE Authentication Methods

        async connectWallet(walletId) {
            if (this.connecting || this.signing || this.checking) return;
            this.authError = '';
            if (!walletId) window.dispatchEvent(new Event('eip6963:requestProvider'));
            const wallets = listWallets();
            const wallet = walletId ? wallets.find(item => item.id === walletId) :
                (wallets.length === 1 ? wallets[0] : undefined);
            if (!wallet) {
                refreshWalletOptions();
                if (!wallets.length) this.authError = 'No wallet is available on this page. Open it in the browser profile with MetaMask installed and allow the extension access to this site.';
                else if (walletId) this.authError = 'That wallet is no longer available. Choose an available wallet.';
                return;
            }

            this.connecting = true;

            try {
                // Request account access
                const accounts = await wallet.provider.request({
                    method: 'eth_requestAccounts'
                });

                if (accounts.length > 0) {
                    connectedProvider = wallet.provider;
                    this.connectedAddress = accounts[0];
                    this.walletConnected = true;
                    await this.signIn();
                } else {
                    this.authError = 'No wallet accounts found';
                }
            } catch (error) {
                if (error.code === -32002) this.authError = `Open ${wallet.name} to finish the pending connection request.`;
                else if (error.code === 4001) this.authError = `Connection to ${wallet.name} was cancelled.`;
                else if (error.code === 4900 || error.message === 'Not connected') {
                    this.authError = `${wallet.name} reported a disconnected provider. Check the extension's site access for ${window.location.host}, then reload this tab.`;
                }
                else this.authError = `${wallet.name} could not connect: ${error.message || 'Unknown error'}`;
                console.error('Wallet connection failed:', error);
            } finally {
                this.connecting = false;
            }
        },

        async signIn() {
            if (this.signing || this.isAuthenticated || !this.connectedAddress) return;
            this.signing = true;
            this.authError = '';

            try {
                const chainId = Number(await connectedProvider.request({ method: 'eth_chainId' }));
                if (!Number.isSafeInteger(chainId) || chainId < 1) throw new Error('Wallet returned an invalid chain ID');
                const params = new URLSearchParams({ address: this.connectedAddress });
                const nonceResponse = await this.fetch(`/api/siwe/nonce?${params}`);
                if (!nonceResponse.ok) {
                    throw new Error('Failed to get nonce from server');
                }
                const { nonce, address: checksumAddress } = await nonceResponse.json();

                // Step 3: Create SIWE message with strict EIP-4361 format
                const domain = window.location.host;
                const issuedAt = new Date().toISOString();
                
                const message = `${domain} wants you to sign in with your Ethereum account:
${checksumAddress}

Sign in

URI: ${window.location.origin}
Version: 1
Chain ID: ${chainId}
Nonce: ${nonce}
Issued At: ${issuedAt}`;

                // Convert message from utf8 to hex
                const encoder = new TextEncoder();
                const bytes = encoder.encode(message);
                const hex = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
                const msg = `0x${hex}`;

                // Step 4: Sign the message
                const signature = await connectedProvider.request({
                    method: 'personal_sign',
                    params: [msg, checksumAddress]
                });

                // Step 5: Verify signature with backend
                const loginResponse = await fetch('/api/siwe/verify', {
                    method: 'POST',
                    credentials: 'include', // CRITICAL for cookies to work with CORS
                    headers: {
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({ message, signature })
                });

                if (!loginResponse.ok) {
                    let errorMsg = 'Authentication failed';
                    try {
                        const errData = await loginResponse.json();
                        errorMsg = errData.error || errorMsg;
                    } catch {
                        if (loginResponse.status === 0 || loginResponse.type === 'opaque') {
                            errorMsg = 'Request blocked by CORS — the server may not be configured to allow this domain';
                        } else {
                            errorMsg = `Server error (${loginResponse.status}) — check server logs for details`;
                        }
                    }
                    this.authError = errorMsg;
                    return;
                }

                const result = await loginResponse.json();

                if (result.success) {
                    this.isAuthenticated = true;
                    this.connectedAddress = checksumAddress;
                    this.authError = '';
                    
                    await this.loadDashboardData();
                } else {
                    this.authError = result.error || 'Authentication failed';
                }

            } catch (error) {
                if (error.code === 4001) {
                    this.authError = 'You rejected the signature request';
                } else if (error.message && error.message.includes('User denied')) {
                    this.authError = 'Signature was cancelled';
                } else if (error.message && error.message.includes('Failed to fetch')) {
                    this.authError = 'Request blocked — possible CORS or network issue. Check server configuration.';
                } else {
                    this.authError = 'Sign-in failed: ' + (error.message || 'Unknown error');
                }
                console.error('Sign in failed:', error);
            } finally {
                this.signing = false;
            }
        },

        async logout() {
            try {
                await fetch('/api/siwe/logout', { 
                    method: 'POST',
                    credentials: 'include' // Required for cookies with CORS
                });
                
                // Reset authentication state
                this.isAuthenticated = false;
                this.walletConnected = false;
                this.connectedAddress = null;
                this.authError = '';
                
                // Reload page to reset dashboard state
                window.location.reload();
            } catch (error) {
                console.error('Logout failed:', error);
            }
        },

        // ===== AI Replies Functions =====

        async loadAIRepliesStatus() {
            try {
                const statusResponse = await this.fetch('/api/admin/ai-replies-status');
                if (statusResponse.ok) {
                    const data = await statusResponse.json();
                    this.aiRepliesEnabled = data.enabled || false;
                    this.openaiConfigured = data.openaiConfigured || false;
                    this.aiRepliesGenerated = data.generatedCount || 0;
                }
            } catch (error) {
                console.error('Failed to load AI replies status:', error);
            }
        },

        async toggleAIReplies() {
            try {
                this.loading = true;
                const newState = !this.aiRepliesEnabled;

                const response = await this.fetch('/api/admin/toggle-ai-replies', {
                    method: 'POST',
                    body: JSON.stringify({ enabled: newState })
                });

                if (response.ok) {
                    this.aiRepliesEnabled = newState;
                    this.showAIReplyMessage(
                        `AI Replies ${newState ? 'enabled' : 'disabled'} successfully`,
                        'success'
                    );
                } else {
                    const data = await response.json();
                    this.showAIReplyMessage(data.error || 'Failed to toggle AI replies', 'error');
                }
            } catch (error) {
                console.error('Toggle AI replies failed:', error);
                this.showAIReplyMessage(error.message, 'error');
            } finally {
                this.loading = false;
            }
        },

        // ===== Weekly Summary Functions (Phase 8) =====
        // All four user-facing actions (load, generate, post, discard) use the
        // same `weeklySummary.message` slot for inline feedback. `loading` is
        // for refresh; `generating` and `posting` are separate so the buttons
        // can spin independently.

        /**
         * Load all weekly-summary state in one shot: status, pending preview,
         * history. Called on init() and after any mutation.
         */
        async loadWeeklySummary() {
            this.weeklySummary.loading = true;
            try {
                // Fire all three in parallel — they hit different endpoints.
                const [statusRes, pendingRes, historyRes] = await Promise.all([
                    this.fetch('/api/admin/weekly-summary/status'),
                    this.fetch('/api/admin/weekly-summary/pending'),
                    this.fetch('/api/admin/weekly-summary/history?limit=12'),
                ]);

                if (statusRes.ok) {
                    const data = await statusRes.json();
                    this.weeklySummary.autoEnabled = !!data.autoEnabled;
                    this.weeklySummary.serviceInjected = !!data.weeklySummaryServiceInjected;
                    this.weeklySummary.nextGenRunTime = data.nextGenRunTime;
                    this.weeklySummary.nextPostRunTime = data.nextPostRunTime;
                }

                // pending returns 404 when there's no pending row — that's the
                // common case, not an error. Treat 404 as "no pending".
                if (pendingRes.ok) {
                    const data = await pendingRes.json();
                    this.weeklySummary.pending = data.summary || null;
                } else if (pendingRes.status === 404) {
                    this.weeklySummary.pending = null;
                }

                if (historyRes.ok) {
                    const data = await historyRes.json();
                    this.weeklySummary.history = data.summaries || [];
                }
            } catch (error) {
                console.error('Failed to load weekly summary:', error);
                this.showWeeklySummaryMessage(`Load failed: ${error.message}`, 'error');
            } finally {
                this.weeklySummary.loading = false;
            }
        },

        /**
         * Flip the Friday auto-post toggle. Server enforces the dependency
         * contract (Twitter + OpenAI must be enabled to turn ON); failures
         * surface inline with the server's error message.
         */
        async toggleWeeklySummaryAuto() {
            this.weeklySummary.loading = true;
            try {
                const newState = !this.weeklySummary.autoEnabled;
                const response = await this.fetch('/api/admin/toggle-weekly-summary-auto', {
                    method: 'POST',
                    body: JSON.stringify({ enabled: newState }),
                });
                const data = await response.json();
                if (response.ok) {
                    this.weeklySummary.autoEnabled = !!data.enabled;
                    this.showWeeklySummaryMessage(
                        `Friday auto-post ${data.enabled ? 'enabled' : 'disabled'}`,
                        'success'
                    );
                } else {
                    this.showWeeklySummaryMessage(data.error || 'Toggle failed', 'error');
                }
            } catch (error) {
                console.error('Toggle weekly summary auto failed:', error);
                this.showWeeklySummaryMessage(error.message, 'error');
            } finally {
                this.weeklySummary.loading = false;
            }
        },

        /**
         * Manually trigger generation. Long-running (1-3 min for the LLM +
         * Twitter API + Grails analytics fan-out). The button shows a spinner
         * via `weeklySummary.generating` until this resolves.
         */
        async generateWeeklySummary() {
            this.weeklySummary.generating = true;
            this.showWeeklySummaryMessage('Generating thread — this may take 1-3 minutes…', 'success');
            try {
                const response = await this.fetch('/api/admin/weekly-summary/generate', {
                    method: 'POST',
                    body: JSON.stringify({}),
                });
                const data = await response.json();
                if (response.ok) {
                    this.showWeeklySummaryMessage(`Generated pending summary id=${data.id}`, 'success');
                    await this.loadWeeklySummary();
                } else {
                    this.showWeeklySummaryMessage(data.error || 'Generate failed', 'error');
                }
            } catch (error) {
                console.error('Generate weekly summary failed:', error);
                this.showWeeklySummaryMessage(error.message, 'error');
            } finally {
                this.weeklySummary.generating = false;
            }
        },

        /**
         * Post the current pending thread. Defaults to the pending row id; the
         * server resolves it. Idempotent on the server side, so double-clicks
         * are safe (the per-process inflight guard handles it).
         */
        async postWeeklySummary() {
            if (!this.weeklySummary.pending) {
                this.showWeeklySummaryMessage('No pending summary to post', 'error');
                return;
            }
            const id = this.weeklySummary.pending.id;
            if (!confirm(`Post the pending thread (id ${id}) to Twitter? This is irreversible.`)) {
                return;
            }
            this.weeklySummary.posting = true;
            this.showWeeklySummaryMessage('Posting thread…', 'success');
            try {
                const response = await this.fetch('/api/admin/weekly-summary/post', {
                    method: 'POST',
                    body: JSON.stringify({ id }),
                });
                const data = await response.json();
                if (response.ok) {
                    this.showWeeklySummaryMessage(`Posted thread id=${data.id}`, 'success');
                    await this.loadWeeklySummary();
                } else {
                    this.showWeeklySummaryMessage(data.error || 'Post failed', 'error');
                    await this.loadWeeklySummary(); // refresh — may now be partial_posted
                }
            } catch (error) {
                console.error('Post weekly summary failed:', error);
                this.showWeeklySummaryMessage(error.message, 'error');
                await this.loadWeeklySummary();
            } finally {
                this.weeklySummary.posting = false;
            }
        },

        /**
         * Discard the current pending thread. Asks for confirmation since
         * regenerating costs $2-ish in API calls.
         */
        async discardWeeklySummary() {
            if (!this.weeklySummary.pending) {
                this.showWeeklySummaryMessage('No pending summary to discard', 'error');
                return;
            }
            const id = this.weeklySummary.pending.id;
            if (!confirm(`Discard the pending thread (id ${id})? Regenerating costs ~$2.`)) {
                return;
            }
            this.weeklySummary.loading = true;
            try {
                const response = await this.fetch('/api/admin/weekly-summary/discard', {
                    method: 'POST',
                    body: JSON.stringify({ id }),
                });
                const data = await response.json();
                if (response.ok) {
                    this.showWeeklySummaryMessage(`Discarded summary id=${data.id}`, 'success');
                    await this.loadWeeklySummary();
                } else {
                    this.showWeeklySummaryMessage(data.error || 'Discard failed', 'error');
                }
            } catch (error) {
                console.error('Discard weekly summary failed:', error);
                this.showWeeklySummaryMessage(error.message, 'error');
            } finally {
                this.weeklySummary.loading = false;
            }
        },

        /**
         * Set the inline message + type. Auto-clears after 8s for non-error
         * messages so success notifications don't linger forever.
         */
        showWeeklySummaryMessage(text, type) {
            this.weeklySummary.message = text;
            this.weeklySummary.messageType = type || 'success';
            if (type !== 'error') {
                setTimeout(() => {
                    if (this.weeklySummary.message === text) {
                        this.weeklySummary.message = '';
                    }
                }, 8000);
            }
        },

        // ─── Display helpers (used by Alpine x-text bindings) ─────────────

        /** Pretty section labels for the per-tweet badges. */
        weeklySummarySectionLabel(section) {
            const labels = {
                headline: 'Headline',
                by_the_numbers: 'By the Numbers',
                spotlight: 'Spotlight',
                community_pulse: 'Community Pulse',
                top_player: 'Top Player',
            };
            return labels[section] || section;
        },

        /** Tailwind classes for status / section badges. Same palette across both. */
        weeklySummaryStatusBadgeClass(value) {
            const map = {
                pending: 'bg-yellow-100 text-yellow-800',
                posted: 'bg-green-100 text-green-800',
                partial_posted: 'bg-orange-100 text-orange-800',
                failed: 'bg-red-100 text-red-800',
                discarded: 'bg-gray-100 text-gray-800',
                headline: 'bg-amber-100 text-amber-800',
                by_the_numbers: 'bg-blue-100 text-blue-800',
                spotlight: 'bg-purple-100 text-purple-800',
                community_pulse: 'bg-teal-100 text-teal-800',
                top_player: 'bg-pink-100 text-pink-800',
            };
            return map[value] || 'bg-gray-100 text-gray-800';
        },

        /** Format an ISO timestamp in Madrid time for the next-run displays. */
        formatMadridTime(iso) {
            if (!iso) return '';
            try {
                const d = new Date(iso);
                if (Number.isNaN(d.getTime())) return '';
                return d.toLocaleString('en-GB', {
                    timeZone: 'Europe/Madrid',
                    weekday: 'short',
                    day: '2-digit',
                    month: 'short',
                    hour: '2-digit',
                    minute: '2-digit',
                });
            } catch {
                return '';
            }
        },

        /** Generic relative-time formatter for "posted 2h ago" labels. */
        formatRelativeTime(iso) {
            if (!iso) return '';
            try {
                const d = new Date(iso);
                if (Number.isNaN(d.getTime())) return '';
                const diffMs = Date.now() - d.getTime();
                const minutes = Math.round(diffMs / 60000);
                if (minutes < 1) return 'just now';
                if (minutes < 60) return `${minutes}m ago`;
                const hours = Math.round(minutes / 60);
                if (hours < 24) return `${hours}h ago`;
                const days = Math.round(hours / 24);
                if (days < 30) return `${days}d ago`;
                return d.toLocaleDateString();
            } catch {
                return '';
            }
        },

        async refreshPostedTransactions() {
            try {
                this.loading = true;

                // Load posted sales (those with tweet_id)
                const salesResponse = await this.fetch('/api/database/sales?limit=500&page=1');
                if (salesResponse.ok) {
                    const salesData = await salesResponse.json();
                    const sales = salesData.data?.sales || [];
                    console.log('📊 Total sales fetched:', sales.length);
                    console.log('📊 Sample sale object:', sales[0]);
                    console.log('📊 Sales with tweetId:', sales.filter(s => s.tweetId).length);
                    this.postedSales = sales.filter(sale => sale.tweetId);
                    console.log('✅ Posted sales:', this.postedSales.length);
                }

                // Load posted registrations (those with tweet_id)
                const regsResponse = await this.fetch('/api/database/registrations?limit=500&page=1');
                if (regsResponse.ok) {
                    const regsData = await regsResponse.json();
                    const registrations = regsData.data?.registrations || [];
                    console.log('📊 Total registrations fetched:', registrations.length);
                    console.log('📊 Sample registration object:', registrations[0]);
                    console.log('📊 Registrations with tweetId:', registrations.filter(r => r.tweetId).length);
                    this.postedRegistrations = registrations.filter(reg => reg.tweetId);
                    console.log('✅ Posted registrations:', this.postedRegistrations.length);
                }

                // Load posted bids (those with tweet_id)
                const bidsResponse = await this.fetch('/api/database/bids?limit=500&page=1');
                if (bidsResponse.ok) {
                    const bidsData = await bidsResponse.json();
                    const bids = bidsData.data?.bids || [];
                    console.log('📊 Total bids fetched:', bids.length);
                    console.log('📊 Sample bid object:', bids[0]);
                    console.log('📊 Bids with tweetId:', bids.filter(b => b.tweetId).length);
                    this.postedBids = bids.filter(bid => bid.tweetId);
                    console.log('✅ Posted bids:', this.postedBids.length);
                }

                // Load posted renewals (those with tweet_id, grouped by tx_hash)
                const renewalsResponse = await this.fetch('/api/database/renewals?limit=100&page=1');
                if (renewalsResponse.ok) {
                    const renewalsData = await renewalsResponse.json();
                    const renewals = renewalsData.data?.renewals || [];
                    this.postedRenewals = renewals.filter(tx => tx.tweetId);
                    console.log('✅ Posted renewals:', this.postedRenewals.length);
                }
            } catch (error) {
                console.error('Failed to refresh posted transactions:', error);
            } finally {
                this.loading = false;
            }
        },

        clearAIReply() {
            this.generatedAIReply = null;
            this.aiReplyMessage = '';
            if (this._aiReplyPollTimer) {
                clearInterval(this._aiReplyPollTimer);
                this._aiReplyPollTimer = null;
            }
        },

        clearAIReplyNameResearchPreview() {
            this.aiReplyNameResearchPreview = null;
            this.aiReplyNameResearchLoading = false;
        },

        async handleAIReplySelectionChange() {
            this.clearAIReply();
            await this.loadAIReplyNameResearchPreview();
        },

        async loadAIReplyNameResearchPreview() {
            const isRenewal = this.aiReplyType === 'renewal';
            const selectedKey = isRenewal ? this.aiReplyRenewalTxHash : this.aiReplyTransactionId;

            this.aiReplyNameResearchPreview = null;

            if (!selectedKey) {
                return;
            }

            try {
                this.aiReplyNameResearchLoading = true;
                const params = isRenewal
                    ? `type=${this.aiReplyType}&txHash=${encodeURIComponent(selectedKey)}`
                    : `type=${this.aiReplyType}&id=${encodeURIComponent(selectedKey)}`;
                const response = await this.fetch(`/api/ai-reply-name-research?${params}`);

                if (!response.ok) {
                    const data = await response.json().catch(() => ({}));
                    this.aiReplyNameResearchPreview = {
                        ensName: '',
                        text: '',
                        source: '',
                        researchedAt: '',
                        error: data.error || 'Failed to load name research'
                    };
                    return;
                }

                const data = await response.json();
                this.aiReplyNameResearchPreview = {
                    ensName: data.ensName,
                    id: data.research?.id || null,
                    text: data.research?.text || '',
                    source: data.research?.source || '',
                    researchedAt: data.research?.researchedAt || '',
                    updatedAt: data.research?.updatedAt || ''
                };
            } catch (error) {
                console.error('Load name research preview failed:', error);
                this.aiReplyNameResearchPreview = {
                    ensName: '',
                    text: '',
                    source: '',
                    researchedAt: '',
                    error: error.message || 'Failed to load name research'
                };
            } finally {
                this.aiReplyNameResearchLoading = false;
            }
        },

        applyAIReplyPayload(reply, alreadyExists = false) {
            this.generatedAIReply = reply;
            this.generatedAIReply.alreadyExists = alreadyExists;

            if (reply?.nameResearch) {
                this.aiReplyNameResearchPreview = {
                    ensName: this.aiReplyNameResearchPreview?.ensName || '',
                    id: reply.nameResearchId || this.aiReplyNameResearchPreview?.id || null,
                    text: reply.nameResearch,
                    source: this.aiReplyNameResearchPreview?.source || 'generated_reply',
                    researchedAt: this.aiReplyNameResearchPreview?.researchedAt || '',
                    updatedAt: this.aiReplyNameResearchPreview?.updatedAt || ''
                };
            }
        },

        _stopPolling() {
            if (this._aiReplyPollTimer) {
                clearInterval(this._aiReplyPollTimer);
                this._aiReplyPollTimer = null;
            }
        },

        _pollForReply(type, idOrTxHash, forceRegenerate) {
            const pollInterval = 4000; // 4 seconds
            const maxPollTime = 15 * 60 * 1000; // give up after 15 min
            const startedAt = Date.now();

            this._aiReplyPollTimer = setInterval(async () => {
                try {
                    const elapsed = Math.round((Date.now() - startedAt) / 1000);
                    this.aiReplyMessage = `Generating AI reply… ${elapsed}s elapsed`;
                    this.aiReplyMessageType = 'info';

                    // Renewals use txHash instead of numeric id for the status endpoint
                    const statusParams = type === 'renewal'
                        ? `type=${type}&txHash=${encodeURIComponent(idOrTxHash)}`
                        : `type=${type}&id=${idOrTxHash}`;
                    const resp = await this.fetch(`/api/ai-reply-status?${statusParams}`);
                    if (!resp.ok) return; // transient error, retry next tick

                    const data = await resp.json();

                    if (data.status === 'completed' && data.reply) {
                        this._stopPolling();
                        this.applyAIReplyPayload(data.reply, false);
                        this.aiReplyGenerating = false;
                        this.showAIReplyMessage(
                            forceRegenerate ? 'New AI reply generated successfully' : 'AI reply generated successfully',
                            'success'
                        );
                        return;
                    }

                    if (data.status === 'failed') {
                        this._stopPolling();
                        this.aiReplyGenerating = false;
                        this.showAIReplyMessage(data.error || 'AI reply generation failed', 'error');
                        return;
                    }

                    if (Date.now() - startedAt > maxPollTime) {
                        this._stopPolling();
                        this.aiReplyGenerating = false;
                        this.showAIReplyMessage('Generation is taking unusually long. Check back later.', 'error');
                        return;
                    }
                } catch (err) {
                    console.error('Poll error:', err);
                }
            }, pollInterval);
        },

        async generateAIReply(forceRegenerate = false) {
            const isRenewal = this.aiReplyType === 'renewal';
            if (!isRenewal && !this.aiReplyTransactionId) {
                this.showAIReplyMessage('Please select a transaction', 'error');
                return;
            }
            if (isRenewal && !this.aiReplyRenewalTxHash) {
                this.showAIReplyMessage('Please select a renewal tx', 'error');
                return;
            }

            if (!this.aiRepliesEnabled) {
                this.showAIReplyMessage('AI Replies are disabled. Please enable them first.', 'error');
                return;
            }

            try {
                this.aiReplyGenerating = true;
                if (!forceRegenerate) {
                    this.clearAIReply();
                }

                const type = this.aiReplyType;
                // Renewals send txHash instead of numeric id
                const bodyPayload = isRenewal
                    ? {
                        type,
                        txHash: this.aiReplyRenewalTxHash,
                        forceRegenerate,
                        redoNameResearch: this.aiReplyRedoNameResearch
                    }
                    : {
                        type,
                        id: parseInt(this.aiReplyTransactionId),
                        forceRegenerate,
                        redoNameResearch: this.aiReplyRedoNameResearch
                    };

                const response = await this.fetch('/api/ai-reply-generate', {
                    method: 'POST',
                    body: JSON.stringify(bodyPayload)
                });

                if (!response.ok) {
                    const data = await response.json();
                    this.showAIReplyMessage(data.error || 'Failed to start AI reply generation', 'error');
                    this.aiReplyGenerating = false;
                    return;
                }

                const data = await response.json();

                // Reply already exists — returned synchronously
                if (data.alreadyExists && data.reply) {
                    this.applyAIReplyPayload(data.reply, true);
                    this.aiReplyGenerating = false;
                    this.showAIReplyMessage(
                        'Reply already exists. Click "Regenerate" to create a new one.',
                        'info'
                    );
                    return;
                }

                // Generation kicked off in background — start polling
                if (data.status === 'generating') {
                    this.aiReplyMessage = 'Generating AI reply… 0s elapsed';
                    this.aiReplyMessageType = 'info';
                    const pollKey = isRenewal ? this.aiReplyRenewalTxHash : parseInt(this.aiReplyTransactionId);
                    this._pollForReply(type, pollKey, forceRegenerate);
                    return;
                }

            } catch (error) {
                console.error('Generate AI reply failed:', error);
                this.showAIReplyMessage(error.message, 'error');
                this.aiReplyGenerating = false;
            }
        },

        async regenerateAIReply() {
            await this.generateAIReply(true);
        },

        async sendAIReplyPost() {
            if (!this.generatedAIReply) {
                this.showAIReplyMessage('No AI reply to send', 'error');
                return;
            }

            try {
                this.aiReplySending = true;

                // Post reply to Twitter
                // This endpoint doesn't exist yet - placeholder
                const response = await this.fetch('/api/ai-reply-post', {
                    method: 'POST',
                    body: JSON.stringify({
                        replyId: this.generatedAIReply.id
                    })
                });

                if (response.ok) {
                    const data = await response.json();
                    this.showAIReplyMessage(
                        'AI reply posted successfully!',
                        'success'
                    );
                    
                    // Clear the generated reply after posting
                    setTimeout(() => {
                        this.clearAIReply();
                        this.aiReplyTransactionId = '';
                    }, 2000);
                } else {
                    const data = await response.json();
                    this.showAIReplyMessage(
                        data.error || 'Failed to post AI reply',
                        'error'
                    );
                }
            } catch (error) {
                console.error('Send AI reply failed:', error);
                this.showAIReplyMessage(error.message, 'error');
            } finally {
                this.aiReplySending = false;
            }
        },

        showAIReplyMessage(message, type = 'info') {
            this.aiReplyMessage = message;
            this.aiReplyMessageType = type;
        }
    };
}

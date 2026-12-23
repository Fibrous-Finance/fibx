export const POOL_ADDRESSES_PROVIDER_ABI = [
	{
		name: "getPoolDataProvider",
		type: "function",
		stateMutability: "view",
		inputs: [],
		outputs: [{ type: "address" }],
	},
	{
		name: "getPriceOracle",
		type: "function",
		stateMutability: "view",
		inputs: [],
		outputs: [{ type: "address" }],
	},
] as const;

export const ORACLE_ABI = [
	{
		name: "getAssetsPrices",
		type: "function",
		stateMutability: "view",
		inputs: [{ name: "assets", type: "address[]" }],
		outputs: [{ type: "uint256[]" }],
	},
] as const;

export const POOL_DATA_PROVIDER_ABI = [
	{
		name: "getUserReserveData",
		type: "function",
		stateMutability: "view",
		inputs: [
			{ name: "asset", type: "address" },
			{ name: "user", type: "address" },
		],
		outputs: [
			{ name: "currentATokenBalance", type: "uint256" },
			{ name: "currentStableDebt", type: "uint256" },
			{ name: "currentVariableDebt", type: "uint256" },
			{ name: "principalStableDebt", type: "uint256" },
			{ name: "scaledVariableDebt", type: "uint256" },
			{ name: "stableBorrowRate", type: "uint256" },
			{ name: "liquidityRate", type: "uint256" },
			{ name: "stableRateLastUpdated", type: "uint40" },
			{ name: "usageAsCollateralEnabled", type: "bool" },
		],
	},
	{
		name: "getAllReservesTokens",
		type: "function",
		stateMutability: "view",
		inputs: [],
		outputs: [
			{
				type: "tuple[]",
				components: [
					{ name: "symbol", type: "string" },
					{ name: "tokenAddress", type: "address" },
				],
			},
		],
	},
	{
		name: "getReserveData",
		type: "function",
		stateMutability: "view",
		inputs: [{ name: "asset", type: "address" }],
		outputs: [
			{ name: "unbacked", type: "uint256" },
			{ name: "accruedToTreasuryScaled", type: "uint256" },
			{ name: "totalAToken", type: "uint256" },
			{ name: "totalStableDebt", type: "uint256" },
			{ name: "totalVariableDebt", type: "uint256" },
			{ name: "liquidityRate", type: "uint256" },
			{ name: "variableBorrowRate", type: "uint256" },
			{ name: "stableBorrowRate", type: "uint256" },
			{ name: "averageStableBorrowRate", type: "uint256" },
			{ name: "liquidityIndex", type: "uint256" },
			{ name: "variableBorrowIndex", type: "uint256" },
			{ name: "lastUpdateTimestamp", type: "uint40" },
		],
	},
	{
		name: "getReserveConfigurationData",
		type: "function",
		stateMutability: "view",
		inputs: [{ name: "asset", type: "address" }],
		outputs: [
			{ name: "decimals", type: "uint256" },
			{ name: "ltv", type: "uint256" },
			{ name: "liquidationThreshold", type: "uint256" },
			{ name: "liquidationBonus", type: "uint256" },
			{ name: "reserveFactor", type: "uint256" },
			{ name: "usageAsCollateralEnabled", type: "bool" },
			{ name: "borrowingEnabled", type: "bool" },
			{ name: "stableBorrowRateEnabled", type: "bool" },
			{ name: "isActive", type: "bool" },
			{ name: "isFrozen", type: "bool" },
		],
	},
	{
		name: "getReserveCaps",
		type: "function",
		stateMutability: "view",
		inputs: [{ name: "asset", type: "address" }],
		outputs: [
			{ name: "borrowCap", type: "uint256" },
			{ name: "supplyCap", type: "uint256" },
		],
	},
	{
		name: "getPaused",
		type: "function",
		stateMutability: "view",
		inputs: [{ name: "asset", type: "address" }],
		outputs: [{ name: "isPaused", type: "bool" }],
	},
] as const;

export const POOL_ABI = [
	{
		name: "supply",
		type: "function",
		stateMutability: "nonpayable",
		inputs: [
			{ name: "asset", type: "address" },
			{ name: "amount", type: "uint256" },
			{ name: "onBehalfOf", type: "address" },
			{ name: "referralCode", type: "uint16" },
		],
		outputs: [],
	},
	{
		name: "withdraw",
		type: "function",
		stateMutability: "nonpayable",
		inputs: [
			{ name: "asset", type: "address" },
			{ name: "amount", type: "uint256" },
			{ name: "to", type: "address" },
		],
		outputs: [{ type: "uint256" }],
	},
	{
		name: "borrow",
		type: "function",
		stateMutability: "nonpayable",
		inputs: [
			{ name: "asset", type: "address" },
			{ name: "amount", type: "uint256" },
			{ name: "interestRateMode", type: "uint256" },
			{ name: "referralCode", type: "uint16" },
			{ name: "onBehalfOf", type: "address" },
		],
		outputs: [],
	},
	{
		name: "repay",
		type: "function",
		stateMutability: "nonpayable",
		inputs: [
			{ name: "asset", type: "address" },
			{ name: "amount", type: "uint256" },
			{ name: "interestRateMode", type: "uint256" },
			{ name: "onBehalfOf", type: "address" },
		],
		outputs: [{ type: "uint256" }],
	},
	{
		name: "getUserAccountData",
		type: "function",
		stateMutability: "view",
		inputs: [{ name: "user", type: "address" }],
		outputs: [
			{ name: "totalCollateralBase", type: "uint256" },
			{ name: "totalDebtBase", type: "uint256" },
			{ name: "availableBorrowsBase", type: "uint256" },
			{ name: "currentLiquidationThreshold", type: "uint256" },
			{ name: "ltv", type: "uint256" },
			{ name: "healthFactor", type: "uint256" },
		],
	},
	{
		name: "getVirtualUnderlyingBalance",
		type: "function",
		stateMutability: "view",
		inputs: [{ name: "asset", type: "address" }],
		outputs: [{ type: "uint128" }],
	},
	{
		name: "getUserEMode",
		type: "function",
		stateMutability: "view",
		inputs: [{ name: "user", type: "address" }],
		outputs: [{ type: "uint256" }],
	},
	{
		name: "getEModeCategoryCollateralConfig",
		type: "function",
		stateMutability: "view",
		inputs: [{ name: "id", type: "uint8" }],
		outputs: [
			{
				type: "tuple",
				components: [
					{ name: "ltv", type: "uint16" },
					{ name: "liquidationThreshold", type: "uint16" },
					{ name: "liquidationBonus", type: "uint16" },
				],
			},
		],
	},
	{
		name: "Withdraw",
		type: "event",
		inputs: [
			{ name: "reserve", type: "address", indexed: true },
			{ name: "user", type: "address", indexed: true },
			{ name: "to", type: "address", indexed: true },
			{ name: "amount", type: "uint256", indexed: false },
		],
	},
	{
		name: "Repay",
		type: "event",
		inputs: [
			{ name: "reserve", type: "address", indexed: true },
			{ name: "user", type: "address", indexed: true },
			{ name: "repayer", type: "address", indexed: true },
			{ name: "amount", type: "uint256", indexed: false },
			{ name: "useATokens", type: "bool", indexed: false },
		],
	},
	// Every refusal the four actions above can meet. Without its ABI entry one
	// arrives as a bare selector, and chain/revert.ts has the words for each.
	{ name: "InvalidAmount", type: "error", inputs: [] },
	{ name: "ReserveInactive", type: "error", inputs: [] },
	{ name: "ReservePaused", type: "error", inputs: [] },
	{ name: "ReserveFrozen", type: "error", inputs: [] },
	{ name: "SupplyCapExceeded", type: "error", inputs: [] },
	{ name: "BorrowCapExceeded", type: "error", inputs: [] },
	{ name: "BorrowingNotEnabled", type: "error", inputs: [] },
	{ name: "NotBorrowableInEMode", type: "error", inputs: [] },
	{ name: "LtvValidationFailed", type: "error", inputs: [] },
	{ name: "CollateralCannotCoverNewBorrow", type: "error", inputs: [] },
	{ name: "HealthFactorLowerThanLiquidationThreshold", type: "error", inputs: [] },
	{ name: "NotEnoughAvailableUserBalance", type: "error", inputs: [] },
	{ name: "NoDebtOfSelectedType", type: "error", inputs: [] },
] as const;

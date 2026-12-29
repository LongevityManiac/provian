// Platform resolution removes the optional wallet actions from every entry point.
export const WalletAction = () => null;
export const WalletDestination = () => null;
export const archiveFunding = () => undefined;

export const historyFilters = [] as const;
export const recipientLabel = 'send.to';

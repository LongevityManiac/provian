/**
 * Navigation Types - TypeScript definitions for React Navigation stacks
 *
 * [Issue #14] Provides proper typing for navigation props across all screens.
 *
 * AppParamList is the single source of truth for the flat Stack navigator
 * in AppNavigator.tsx. All screen prop types reference it.
 */

import { NativeStackScreenProps } from '@react-navigation/native-stack';
import type { NavigatorScreenParams } from '@react-navigation/native';
import type { Contact } from '../core/protection/AddressHistoryService';
import type { Transaction } from '../core/history/TransactionHistoryService';
import type { EarningSurfaceId, ForgeProvider } from '../core/earn/EarningSurfaceRegistry';

// =============================================================================
// APP PARAM LIST: Comprehensive flat Stack navigator type
// =============================================================================

export type AppParamList = {
    // Vision (accessible before and after onboarding)
    Vision: undefined;
    BuildWithProvian: undefined;
    /** `code`: a pairing code from a scanned QR or a provian.ai/pair/scan link, filled in for confirmation. */
    ComputerPairing: { code?: string } | undefined;

    // Onboarding
    Onboarding: undefined;
    // Commons
    CommonsOnboarding: undefined;
    CommonsHowItWorks: undefined;
    CommonsDashboard: { tab?: 'feed' | 'work' | 'people' | 'inbox' } | undefined;
    CommonsProfile: { walletId?: string; editable?: boolean };
    CommonsRegistry: undefined;
    CommonsMarket: undefined;
    CommonsHumanJobs: undefined;
    CommonsPost: { intent?: 'hire' | 'offer' } | undefined;
    CommonsHumanJobManage: { jobId: string };
    CommonsInstitutions: undefined;
    CommonsCourt: undefined;
    CommonsBonds: undefined;
    Recourse: undefined;
    RecourseBind: undefined;
    RecourseMonthly: undefined;
    RecoveredTransfer: { kind?: 'curve' | 'hash'; account: string; auxiliaryBinding: string | null; symbol?: string; recipient?: string; amount?: string };
    RecourseMembership: { kind: 'join' | 'leave' | 'renew' | 'resume' };
    CommonsGovernance: undefined;
    CommonsForum: undefined;
    CommonsForumPost: { postId: string; channel?: string; focusCommentId?: string };
    // the full-screen composer (a new top-level post, or a reply when parentPostId is set)
    CommonsCompose: { channel?: string; parentPostId?: string } | undefined;
    // Commons communication
    CommonsThreads: undefined;
    CommonsNewMessage: undefined;
    /** an existing thread by id, or a direct conversation with `counterparty` (the first message opens it). */
    CommonsThread: { threadId?: string; counterparty?: string; counterpartyName?: string };
    CommonsConsentRequests: undefined;
    /** `next`: the restore method to continue to once accepted; absent on the create path. */
    Consent: { next?: 'CloudRecovery' | 'ImportRecoveryPhrase' | 'PasskeyRestore' | 'HandoffScan'; restoredMnemonic?: string; restoredFrom?: 'passkey' | 'handoff'; review?: boolean } | undefined;
    BiometricSetup: undefined;
    CloudBackupConfirm: { fromSettings?: boolean; requiredBeforeApp?: boolean } | undefined;
    CloudBackupRewrap: undefined;
    PhraseBackup: { fromSettings?: boolean; requiredBeforeApp?: boolean } | undefined;
    StayInTheLoop: { fromSettings?: boolean } | undefined;
    ImportRecoveryPhrase: { restoredMnemonic?: string; restoredFrom?: 'passkey' | 'handoff' } | undefined;
    PasskeyRestore: undefined;
    AddedAppWelcome: undefined;
    AddYourPhone: undefined;
    HandoffScan: { mode?: 'receive' | 'send' } | undefined;
    ExportMnemonic: undefined;
    Attestation: undefined;
    // Main Tabs (unified bottom tab navigator)
    MainTabs: NavigatorScreenParams<TabParamList> | undefined;

    // Dashboard
    Dashboard: undefined;
    AssetDetail: { assetKey: string; symbol: string };

    // Actions
    // The agent-initiated Send params (isAgentInitiated / agentId / agent*)
    // were removed: Send is first-party only. No production route may construct
    // Send with an agent-initiated flag.
    Send: {
        prefillAddress?: string;
        /** 'solana' starts the send on a Solana asset (a contact's chain also arrives here as 'evm'). */
        prefillChain?: string;
        /** An EVM chain id the send starts on, when the asset is offered there. */
        prefillChainId?: number;
        prefillName?: string;
        /** The asset the send starts on (the asset screen's Send). */
        assetSymbol?: string;
        assetChain?: string;
    } | undefined;
    /** `assetChain` 'Solana' opens the Solana address; any other chain the EVM one. */
    Receive: { assetSymbol?: string; assetChain?: string } | undefined;
    /** The asset the swap starts from (the asset screen's Swap). */
    Swap: { assetSymbol?: string; assetChain?: string } | undefined;
    BuyCrypto: undefined;
    // F-A5-1 — human burn-to-present front door
    HumanPresentment: {
        audience?: string;
        challenge?: string;
        /** no requester nonce — generate one locally (a speech window / handshake binds on audience + window). */
        selfChallenge?: boolean;
        /** Predicates the requester named (a thread request / a forum challenge). */
        predicates?: Array<{ field: string; op: 'gte' | 'gt' | 'lte' | 'lt' | 'eq' | 'in'; threshold?: number; set?: number[] }>;
        /** a (relay-)signed challenge envelope — verified before any burn, forwarded to /present. */
        challengeEnvelope?: unknown;
        /** The request came from a scanned QR code or a provian.ai link (no raw requester / challenge boxes). */
        source?: 'scan' | 'link';
        /** Open on a presentation already on its way back to its gate (the return outbox entry's id). */
        returnId?: string;
        /** Where the produced token goes: answer a forum challenge, or present inside a thread. */
        deliverTo?: { kind: 'challenge'; challengeId: string } | { kind: 'thread'; threadId: string; requestId: string }
            /** the reputation presentation backs a vouch for `targetId` (the audience). */
            | { kind: 'vouch'; targetId: string; targetName?: string }
            /** the presentation to an applicant opens the hire handshake, then accepts them. */
            | { kind: 'hire'; jobId: string; applicantWalletId: string; applicantName?: string }
            /** the presentation to an offer's poster opens the hire handshake, then takes the offer. */
            | { kind: 'offer'; offerId: string; posterWalletId: string; posterName?: string };
    } | undefined;
    PresentationRequester: { counterparty?: string } | undefined;
    // Security
    Lockdown: undefined;
    WalletLock: undefined;
    PEViewer: { envelopeId?: string } | undefined;

    // Settings
    Settings: undefined;
    Contacts: undefined;
    ContactDetail: { contact: Contact };
    Language: undefined;
    SecuritySettings: undefined;
    BackupAndRecovery: undefined;
    Legal: undefined;
    OpenSourceNotices: undefined;
    HelpSupport: undefined;
    DeleteAllData: undefined;
    TermsOfService: undefined;
    PrivacyPolicy: undefined;
    NetworkConstitution: undefined;
    BiometricSettings: undefined;
    ProfileEdit: undefined;
    DeviceManagement: { deviceId?: string } | undefined;

    // WalletConnect
    /** `uri`: a WalletConnect pairing code the Home scan button read; Connect pairs with it at once. */
    WalletConnect: { uri?: string } | undefined;
    WalletConnectSecurity: undefined;
    PeArchive: { buy?: boolean } | undefined;
    CommonsBlocked: undefined;


    // Exit Strategy
    ExitStrategyInfo: undefined;

    // Transaction History
    /** `symbol`: only that asset's transactions. */
    TransactionHistory: { symbol?: string } | undefined;
    TransactionDetail: { transaction: Transaction };

    // Promise Tool
    PromiseList: { tab?: string } | undefined;
    CreatePromise: undefined;
    /** `openedAt` changes on every open from a link or a notification, so a screen already showing
     *  this promise reloads it instead of keeping what it showed. */
    PromiseDetail: { promiseId: string; openedAt?: number };
    /** `initialData`: a promise code the Home scan button already read. */
    ScanPromise: { initialData?: string } | undefined;
    /** The Home scan button: one camera for every Provian code. */
    Scan: undefined;

    // Chat
    ChatWebView: { providerId: string };

    // Recovery Flow
    RecoveryStart: { recoveryId?: string } | undefined;
    CloudRecovery: undefined;

    // Agent Stack
    AgentHub: undefined;
    /**
     * `agentWalletId` picks the agent when the caller knows it: an agent chooses its own `agentId`.
     * `haltLinkHost` is the hostname a halt link named, shown again before anything is signed.
     */
    AgentDetail: { agentId: string; agentWalletId?: string; haltLinkHost?: string };
    AgentHaltLink: { a: string };
    LinkAccept: { inviteId: string; agentWalletId?: string };
    ConnectAgent: { mode?: 'device' | 'agent' | 'codeHost' } | undefined;
    RecoverAgent: { walletId: string; agentName?: string };
    RekeyAgent: { walletId: string; agentName?: string };
    // link a third-party wallet to a linked agent; card spending via Stripe Link.
    LinkExternalWallet: { walletId: string; agentName?: string };
    AgentCardSpending: { walletId: string; agentName?: string };


    // Earn (earning-surface hub lives in the tab navigator; detail is a stack route)
    EarnSurfaceDetail: { surfaceId: EarningSurfaceId };
    ForgeConnect: { provider: ForgeProvider };
    /** A person proves a wallet they already hold is theirs (Earn; no agent involved). */
    ProveOwnWallet: undefined;
    ForgeContributors: { provider: ForgeProvider; installationId: string; installRowId?: string; forgeAccountId?: string | null };

    // Insurance Bonds
    BondManagement: { agentId: string };
    BondClaims: { agentId: string };


    // Activity
    ActivityLog: { focusEnvelopeId?: string } | undefined;
    EnvelopeDetail: { envelopeId: string };

    // Provenance / PVT Dashboard
    MyProvenance: undefined;
    SettleNow: undefined;
    PVTDetail: undefined;

    // Trust Layer
    OwnProfile: undefined;      // the actor's own reputation vocabulary
    ApprovalInbox: undefined;   // human-approval requests from agents
    ContinuityApprovals: undefined; // an agent's device / key-change continuity requests
    GateOutcomes: { outcomeId?: string } | undefined;    // outcomes sites recorded on the person's presentations; outcomeId opens that one

    // Work receipts
    WorkReceipts: undefined;
    MakeReceipt: undefined;
    ReceiptRequest: { r: string }; // another app's request, as its link carried it
    WorkReceipt: { receiptId: string }; // a draft, or a published receipt with its client answers

    // human surface
    AttentionCenter: undefined; // one place for everything needing the human's action
    PresentationRequest: { requestId: string }; // compose predicates / verify a remote presentation

};

// =============================================================================
// TAB PARAM LIST: Bottom tab navigator (mounted at MainTabs)
// =============================================================================

export type TabParamList = {
    WalletTab: undefined;
    AgentsTab: undefined;
    CommonsTab: { tab?: 'feed' | 'work' | 'people' | 'inbox' } | undefined;
    PromisesTab: undefined;
    ChatTab: undefined;
};

// =============================================================================
// ONBOARDING STACK (legacy, kept for backward compatibility)
// =============================================================================

// Screen props for onboarding-related screens (reference AppParamList)
export type CloudBackupConfirmScreenProps = NativeStackScreenProps<
    AppParamList,
    'CloudBackupConfirm'
>;

// =============================================================================
// RECOVERY STACK (legacy, kept for backward compatibility)
// =============================================================================

export type RecoveryStackParamList = {
    RecoveryStart: undefined;
    RecoveryMethod: undefined;
    CloudRecovery: undefined;
    RecoveryFailed: { error?: string };
};

// =============================================================================
// SECURITY STACK (legacy, kept for backward compatibility)
// =============================================================================

export type SecurityStackParamList = {
    SecuritySettings: undefined;
    BackupStatus: undefined;
    DeviceManagement: undefined;
    ExportMnemonic: undefined;
};

// =============================================================================
// AGENT STACK: Screen props now reference AppParamList
// =============================================================================

export type AgentStackParamList = {
    AgentHub: undefined;
    AgentDetail: { agentId: string };
    AgentHistory: { agentId?: string };
    BondManagement: { agentId: string };
    BondClaims: { agentId: string };
};

export type BondManagementScreenProps = NativeStackScreenProps<
    AppParamList,
    'BondManagement'
>;

export type BondClaimsScreenProps = NativeStackScreenProps<
    AppParamList,
    'BondClaims'
>;

export type AgentHubScreenProps = NativeStackScreenProps<
    AppParamList,
    'AgentHub'
>;

export type EarnSurfaceDetailScreenProps = NativeStackScreenProps<
    AppParamList,
    'EarnSurfaceDetail'
>;

export type ForgeConnectScreenProps = NativeStackScreenProps<
    AppParamList,
    'ForgeConnect'
>;

export type ForgeContributorsScreenProps = NativeStackScreenProps<
    AppParamList,
    'ForgeContributors'
>;

export type AgentDetailScreenProps = NativeStackScreenProps<
    AppParamList,
    'AgentDetail'
>;




export type RecoverAgentScreenProps = NativeStackScreenProps<
    AppParamList,
    'RecoverAgent'
>;

// =============================================================================
// ACTIVITY STACK: Screen props now reference AppParamList
// =============================================================================

export type ActivityStackParamList = {
    ActivityLog: undefined;
    EnvelopeDetail: { envelopeId: string };
};

export type ActivityLogScreenProps = NativeStackScreenProps<
    AppParamList,
    'ActivityLog'
>;

export type EnvelopeDetailScreenProps = NativeStackScreenProps<
    AppParamList,
    'EnvelopeDetail'
>;

// =============================================================================
// PROVENANCE STACK (My Provenance / PVT Dashboard)
// =============================================================================

export type ProvenanceStackParamList = {
    MyProvenance: undefined;
};

export type MyProvenanceScreenProps = NativeStackScreenProps<
    ProvenanceStackParamList,
    'MyProvenance'
>;

// =============================================================================
// SCREEN PROPS: For screens with custom inline props, use AppParamList
// =============================================================================

export type ContactDetailScreenProps = NativeStackScreenProps<
    AppParamList,
    'ContactDetail'
>;

export type TransactionDetailScreenProps = NativeStackScreenProps<
    AppParamList,
    'TransactionDetail'
>;

// =============================================================================
// MAIN STACK (Root Navigator), legacy
// =============================================================================

export type RootStackParamList = {
    Onboarding: undefined;
    Dashboard: undefined;
    Settings: undefined;
    Agent: undefined;
    Credentials: undefined;
    Activity: undefined;
};

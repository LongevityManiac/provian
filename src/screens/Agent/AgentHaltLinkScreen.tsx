/**
 * Someone opened a link to an agent's halt control (docs/BURN_TO_PRESENT.md, "Halting your agent").
 * The owner goes on to the agent's own page, where they read what a halt does and approve it. Anyone
 * else is told that only the owner can. Nothing is halted, lifted or signed from here.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import { StackActions, useNavigation, useRoute, type NavigationProp, type RouteProp } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import { PrimaryAction, SecondaryAction } from '../../components/ScreenActions';
import { COLORS } from '../../constants/theme';
import { readHaltLinkAgent } from '../../core/agents/agent-halt-link';
import { resolveHaltTarget, type HaltTarget } from '../../core/agents/agentHaltTarget';
import type { AppParamList } from '../../navigation/types';
import { ReceiptFrame, receiptStyles as styles } from '../Receipts/receiptStyles';

export default function AgentHaltLinkScreen(): React.ReactElement {
    const { t } = useTranslation();
    const navigation = useNavigation<NavigationProp<AppParamList>>();
    const { a } = useRoute<RouteProp<AppParamList, 'AgentHaltLink'>>().params;
    const back = (): void => navigation.goBack();
    return (
        <ReceiptFrame title={t('agentHaltLink.title')} onBack={back}>
            {/* A second link opened over this one is a question of its own, so it starts over. */}
            {readHaltLinkAgent(a) !== null ? <Asked key={a} agent={a} onBack={back} />
                : <Answer title={t('agentHaltLink.refusedTitle')} body={t('agentHaltLink.refused')} onClose={back} />}
        </ReceiptFrame>
    );
}

function Asked({ agent, onBack }: { agent: string; onBack: () => void }): React.ReactElement {
    const { t } = useTranslation();
    const navigation = useNavigation<NavigationProp<AppParamList>>();
    const [status, setStatus] = useState<Exclude<HaltTarget['status'], 'owner'> | null>(null);
    const here = useRef(true);

    const check = useCallback(async (): Promise<void> => {
        setStatus(null);
        const target = await resolveHaltTarget(agent);
        if (!here.current) return;
        if (target.status === 'owner') {
            const host = readHaltLinkAgent(agent)?.kind === 'wallet' ? {} : { haltLinkHost: agent };
            navigation.dispatch(StackActions.replace('AgentDetail', { agentId: target.agentId, agentWalletId: target.walletId, ...host }));
        }
        else setStatus(target.status);
    }, [agent, navigation]);

    useEffect(() => {
        here.current = true;
        void check();
        return () => { here.current = false; };
    }, [check]);

    if (status === null) return (
        <View style={styles.busy} accessibilityLiveRegion="polite">
            <ActivityIndicator color={COLORS.primaryLight} />
            <Text style={[styles.text, styles.grow]}>{t('agentHaltLink.checking', { agent })}</Text>
        </View>
    );
    if (status === 'not_owner') return <Answer title={t('agentHaltLink.notOwnerTitle')} body={t('agentHaltLink.notOwner', { agent })} onClose={onBack} />;
    if (status === 'no_agent') return <Answer title={t('agentHaltLink.noAgentTitle')} body={t('agentHaltLink.noAgent', { agent })} onClose={onBack} />;
    return <Answer title={t('agentHaltLink.unknownTitle')} body={t('agentHaltLink.unknown', { agent })} onClose={onBack} onRetry={() => void check()} />;
}

function Answer({ title, body, onClose, onRetry }: { title: string; body: string; onClose: () => void; onRetry?: () => void }): React.ReactElement {
    const { t } = useTranslation();
    return <>
        <Text accessibilityRole="header" style={styles.section}>{title}</Text>
        <Text style={styles.text}>{body}</Text>
        {onRetry === undefined ? <PrimaryAction label={t('common.close')} onPress={onClose} /> : <>
            <PrimaryAction label={t('common.tryAgain')} onPress={onRetry} />
            <SecondaryAction label={t('common.close')} onPress={onClose} />
        </>}
    </>;
}

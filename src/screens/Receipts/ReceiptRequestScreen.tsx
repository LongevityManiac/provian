/**
 * Another app asks for a work receipt (docs/WORK_RECEIPTS.md, "Ask a person to publish one"). This
 * screen reads the link, finds the records it covers and hands over to the draft, where the person
 * checks every line. Nothing goes back to the app from here unless the person declines.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import { StackActions, useNavigation, useRoute, type NavigationProp, type RouteProp } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import { ChoiceChip, PrimaryAction, SecondaryAction } from '../../components/ScreenActions';
import { COLORS } from '../../constants/theme';
import { readReceiptRequest, type ReceiptLinkRequest } from '../../core/meter/receipt-request';
import type { CollectedPes } from '../../core/meter/phoneExport';
import { matchProjects, ReceiptBuildError, type LeftOut } from '../../core/receipts/receiptBuild';
import {
    declineRequest, findAsked, makeAskedDraft, projectsIn, readRecords, recordsOpen, type AskedReceipt, type ReturnableReceipt,
} from '../../core/receipts/receiptRuntime';
import { spanText } from '../../core/receipts/receiptWords';
import type { AppParamList } from '../../navigation/types';
import AskedAnswer from './AskedAnswer';
import AskerCard, { NameList } from './AskerCard';
import LeftOutList from './LeftOutList';
import { ReceiptFrame, receiptStyles as styles } from './receiptStyles';

const MAX_PROJECTS = 20;

export default function ReceiptRequestScreen(): React.ReactElement {
    const { t } = useTranslation();
    const navigation = useNavigation<NavigationProp<AppParamList>>();
    const { r } = useRoute<RouteProp<AppParamList, 'ReceiptRequest'>>().params;
    const read = useMemo(() => readReceiptRequest(r, Date.now()), [r]);
    const back = (): void => navigation.goBack();
    // A second link opened over this one is a request of its own, so it starts over.
    if (read.ok) return <Asked key={r} request={read.request} host={read.host} onBack={back} />;
    return (
        <ReceiptFrame title={t('workReceipts.request.title')} onBack={back}>
            <Text accessibilityRole="header" style={styles.section}>{t('workReceipts.request.refusedTitle')}</Text>
            <Text style={styles.text}>{t('workReceipts.request.refused')}</Text>
            <Text style={styles.small} testID="refused-code">{t('workReceipts.request.refusedCode', { code: read.problem })}</Text>
            <PrimaryAction label={t('common.close')} onPress={back} />
        </ReceiptFrame>
    );
}

function Asked({ request, host, onBack }: { request: ReceiptLinkRequest; host: string; onBack: () => void }): React.ReactElement {
    const { t } = useTranslation();
    const navigation = useNavigation<NavigationProp<AppParamList>>();
    const [found, setFound] = useState<CollectedPes | null>(null);
    /** Chosen projects, or `all` for everything in the dates, or `none` for only what the request brought. */
    const [chosen, setChosen] = useState<readonly string[] | 'all' | 'none'>([]);
    const [missing, setMissing] = useState<readonly string[]>([]);
    const [leftOut, setLeftOut] = useState<readonly LeftOut[]>([]);
    /** This request's receipt when it was published although its draft was deleted here. */
    const [deleted, setDeleted] = useState<ReturnableReceipt | null>(null);
    const [busy, setBusy] = useState(true);
    const [problem, setProblem] = useState<string | null>(null);
    /** A receipt here that can't be opened might be this request's. The person can remove it. */
    const [blocked, setBlocked] = useState(false);
    const here = useRef(true);
    const brought = (request.figures?.length ?? 0) + (request.notes?.length ?? 0) > 0;

    const show = useCallback((made: AskedReceipt): void => {
        if ('deleted' in made) setDeleted(made.deleted);
        else navigation.dispatch(StackActions.replace('WorkReceipt', { receiptId: made.receiptId }));
    }, [navigation]);
    const run = useCallback(async (work: () => Promise<void>, failed = 'workReceipts.readFailed'): Promise<void> => {
        setBusy(true);
        setProblem(null);
        setBlocked(false);
        try {
            await work();
        } catch (error) {
            if (here.current) setBlocked(error instanceof ReceiptBuildError && error.code === 'DRAFTS_UNREADABLE');
            // The dates are the app's, so only the projects can be fewer.
            if (here.current) setProblem(t(!(error instanceof ReceiptBuildError) ? failed
                : error.code === 'TOO_MANY_ACTS' ? 'workReceipts.request.tooManyActs' : `workReceipts.problem.${error.code}`));
        } finally {
            if (here.current) setBusy(false);
        }
    }, [t]);

    const draft = useCallback(async (collected: CollectedPes, records: readonly string[] | undefined): Promise<void> => {
        setLeftOut([]);
        const { made, leftOut: left } = await makeAskedDraft(collected, request, host, records);
        if (!here.current) return;
        if (made !== null) return show(made);
        setProblem(t('workReceipts.nothing'));
        setLeftOut(left);
    }, [request, host, show, t]);

    /** Read the records, then draft at once unless the person has to say which projects count. */
    const collect = useCallback(async (): Promise<void> => {
        const collected = await readRecords({ fromMs: request.from_ms, toMs: Math.min(request.to_ms, Date.now()) });
        if (!here.current) return;
        setFound(collected);
        const names = projectsIn(collected).map((p) => p.name);
        const { matched, unmatched } = matchProjects(names, request.records ?? []);
        setMissing(unmatched);
        setChosen(matched.slice(0, MAX_PROJECTS));
        if (matched.length > 0 && matched.length <= MAX_PROJECTS && unmatched.length === 0) return draft(collected, matched);
    }, [request, draft]);

    useEffect(() => {
        here.current = true;
        void run(async () => {
            const made = await findAsked({ host, state: request.state });
            if (!here.current) return;
            if (made !== null) return show(made);
            // A page that opened this link may not bring up a Face ID or passkey prompt by itself.
            if (await recordsOpen()) await collect();
        });
        return () => { here.current = false; };
        // Once for each request: the screen is keyed by its link.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const projects = found === null ? [] : projectsIn(found);
    const toggle = (name: string): void => setChosen((now) => {
        const list = typeof now === 'string' ? [] : now;
        return list.includes(name) ? list.filter((n) => n !== name) : list.length < MAX_PROJECTS ? [...list, name] : list;
    });
    const decline = (): Promise<void> => run(async () => {
        const made = await declineRequest(request, host);
        if (made === null) onBack();
        else if (here.current) show(made);
    }, 'common.error');

    if (deleted !== null) return <AskedAnswer title={t('workReceipts.request.title')} app={request.app} host={host} receipt={deleted} onBack={onBack} />;

    return (
        <ReceiptFrame title={t('workReceipts.request.title')} onBack={onBack}>
            <AskerCard app={request.app} host={host} brought={false} />
            <Text style={styles.text}>{t('workReceipts.covers', { dates: spanText(request.from_ms, Math.min(request.to_ms, Date.now())) })}</Text>
            {found !== null && <>
                <Text accessibilityRole="header" style={styles.section}>{t('workReceipts.request.pickTitle')}</Text>
                {missing.length > 0 && <NameList label={t('workReceipts.request.missing', { host })} names={missing} testID="missing-projects" />}
                {projects.length === 0 && <Text style={styles.text}>{t('workReceipts.request.noProjects')}</Text>}
                <View style={styles.chips}>
                    {projects.map((p) => <ChoiceChip key={p.name} label={p.name} selected={Array.isArray(chosen) && chosen.includes(p.name)} onPress={() => toggle(p.name)} />)}
                    <ChoiceChip label={t('workReceipts.request.everything')} selected={chosen === 'all'} onPress={() => setChosen('all')} />
                    {brought && <ChoiceChip label={t('workReceipts.request.onlyBrought')} selected={chosen === 'none'} onPress={() => setChosen('none')} />}
                </View>
                <Text style={styles.small}>{t('workReceipts.request.pickNote', { host })}</Text>
            </>}
            {problem !== null && <Text accessibilityRole="alert" style={styles.problem}>{problem}</Text>}
            {blocked && <SecondaryAction label={t('workReceipts.title')} onPress={() => navigation.navigate('WorkReceipts')} />}
            <LeftOutList items={leftOut} />
            {busy ? (
                <View style={styles.busy} accessibilityLiveRegion="polite">
                    <ActivityIndicator color={COLORS.primaryLight} />
                    <Text style={styles.text}>{t('workReceipts.reading')}</Text>
                </View>
            ) : <>
                <PrimaryAction label={t('workReceipts.makeDraft')} disabled={found !== null && chosen.length === 0} testID="make-draft"
                    onPress={() => void run(() => (found === null ? collect() : draft(found, chosen === 'all' ? undefined : chosen === 'none' ? [] : chosen)))} />
                <SecondaryAction label={t('workReceipts.request.decline', { host })} onPress={() => void decline()} />
            </>}
            <Text style={styles.small}>{t('workReceipts.draftNote')}</Text>
        </ReceiptFrame>
    );
}

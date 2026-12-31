/** Choose what a work receipt covers: dates, a project the records name, or a milestone. */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Text, TextInput, View } from 'react-native';
import { StackActions, useNavigation, type NavigationProp } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import { ChoiceChip, PrimaryAction, SecondaryAction } from '../../components/ScreenActions';
import { COLORS } from '../../constants/theme';
import type { CollectedPes } from '../../core/meter/phoneExport';
import { ReceiptBuildError, RECEIPT_NAME_MAX, type LeftOut } from '../../core/receipts/receiptBuild';
import { makeDraft, projectsIn, readRecords } from '../../core/receipts/receiptRuntime';
import { dayInput, rangeOf } from '../../core/receipts/receiptWords';
import type { AppParamList } from '../../navigation/types';
import LeftOutList from './LeftOutList';
import { ReceiptFrame, receiptStyles as styles } from './receiptStyles';

type Scope = 'range' | 'project' | 'milestone';
type Period = 'last7' | 'last30' | 'custom';
const DAY_MS = 86_400_000;

export default function MakeReceiptScreen(): React.ReactElement {
    const { t } = useTranslation();
    const navigation = useNavigation<NavigationProp<AppParamList>>();
    const [scope, setScope] = useState<Scope>('range');
    const [period, setPeriod] = useState<Period>('last7');
    const [from, setFrom] = useState(() => dayInput(Date.now() - 6 * DAY_MS));
    const [to, setTo] = useState(() => dayInput(Date.now()));
    const [milestone, setMilestone] = useState('');
    const [project, setProject] = useState<string | null>(null);
    const [found, setFound] = useState<{ readonly key: string; readonly collected: CollectedPes } | null>(null);
    const [busy, setBusy] = useState(false);
    const [problem, setProblem] = useState<string | null>(null);
    const [leftOut, setLeftOut] = useState<readonly LeftOut[]>([]);
    const here = useRef(true);
    useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);

    const pick = (next: Period): void => {
        setPeriod(next);
        if (next === 'custom') return;
        setFrom(dayInput(Date.now() - (next === 'last7' ? 6 : 29) * DAY_MS));
        setTo(dayInput(Date.now()));
    };
    const key = `${from} ${to}`;
    const projects = found?.key === key ? projectsIn(found.collected) : null;

    /** Read the records, then draft from them unless a project still has to be chosen. */
    const go = useCallback(async (draft: boolean) => {
        const window = rangeOf(from, to, Date.now());
        setProblem(null);
        setLeftOut([]);
        if (window === null) {
            setProblem(t('workReceipts.dateBad'));
            return;
        }
        setBusy(true);
        try {
            const collected = await readRecords(window);
            if (!here.current) return;
            setFound({ key, collected });
            if (!draft) return;
            const name = milestone.trim();
            const made = await makeDraft(collected, {
                ...window, ...(scope === 'project' && project !== null ? { project } : {}), ...(scope === 'milestone' ? { milestone: name } : {}),
            });
            if (!here.current) return;
            if (made.lines.length === 0) {
                setProblem(t('workReceipts.nothing'));
                setLeftOut(made.left_out);
                return;
            }
            navigation.dispatch(StackActions.replace('WorkReceipt', { receiptId: made.receipt_id }));
        } catch (error) {
            if (!here.current) return;
            setProblem(t(error instanceof ReceiptBuildError ? `workReceipts.problem.${error.code}` : 'workReceipts.readFailed'));
        } finally {
            if (here.current) setBusy(false);
        }
    }, [from, to, key, milestone, project, scope, navigation, t]);

    const chosen = project !== null && projects?.some((p) => p.name === project) === true;
    const ready = scope === 'range' || (scope === 'milestone' ? milestone.trim() !== '' : chosen);

    return (
        <ReceiptFrame title={t('workReceipts.make')} onBack={() => navigation.goBack()}>
            <Text accessibilityRole="header" style={styles.section}>{t('workReceipts.chooseTitle')}</Text>
            <View style={styles.chips}>
                <ChoiceChip label={t('workReceipts.byDates')} selected={scope === 'range'} onPress={() => setScope('range')} />
                <ChoiceChip label={t('workReceipts.byProject')} selected={scope === 'project'} onPress={() => setScope('project')} />
                <ChoiceChip label={t('workReceipts.byMilestone')} selected={scope === 'milestone'} onPress={() => setScope('milestone')} />
            </View>
            {scope === 'milestone' && <View>
                <Text style={styles.label}>{t('workReceipts.milestoneName')}</Text>
                <TextInput style={styles.input} value={milestone} onChangeText={setMilestone} maxLength={RECEIPT_NAME_MAX}
                    accessibilityLabel={t('workReceipts.milestoneName')} />
                <Text style={styles.small}>{t('workReceipts.namesNote')}</Text>
            </View>}

            <Text accessibilityRole="header" style={styles.section}>{t('workReceipts.when')}</Text>
            <View style={styles.chips}>
                <ChoiceChip label={t('workReceipts.last7')} selected={period === 'last7'} onPress={() => pick('last7')} />
                <ChoiceChip label={t('workReceipts.last30')} selected={period === 'last30'} onPress={() => pick('last30')} />
                <ChoiceChip label={t('workReceipts.custom')} selected={period === 'custom'} onPress={() => pick('custom')} />
            </View>
            {period === 'custom' && <View>
                <View style={styles.pair}>
                    <View style={styles.grow}>
                        <Text style={styles.label}>{t('workReceipts.from')}</Text>
                        <TextInput style={styles.input} value={from} onChangeText={setFrom} autoCorrect={false} maxLength={10} accessibilityLabel={t('workReceipts.from')} />
                    </View>
                    <View style={styles.grow}>
                        <Text style={styles.label}>{t('workReceipts.to')}</Text>
                        <TextInput style={styles.input} value={to} onChangeText={setTo} autoCorrect={false} maxLength={10} accessibilityLabel={t('workReceipts.to')} />
                    </View>
                </View>
                <Text style={styles.small}>{t('workReceipts.dateHint')}</Text>
            </View>}

            {scope === 'project' && <>
                <Text accessibilityRole="header" style={styles.section}>{t('workReceipts.byProject')}</Text>
                {projects === null
                    ? <Text style={styles.small}>{t('workReceipts.projectHint')}</Text>
                    : projects.length === 0 ? <Text style={styles.text}>{t('workReceipts.noProjects')}</Text>
                        : <View style={styles.chips}>
                            {projects.map((p) => <ChoiceChip key={p.name} label={p.name} selected={p.name === project} onPress={() => setProject(p.name)} />)}
                        </View>}
                {projects === null && !busy && <SecondaryAction label={t('workReceipts.findProjects')} onPress={() => void go(false)} />}
            </>}

            {problem !== null && <Text accessibilityRole="alert" style={styles.problem}>{problem}</Text>}
            <LeftOutList items={leftOut} />
            {busy ? (
                <View style={styles.busy} accessibilityLiveRegion="polite">
                    <ActivityIndicator color={COLORS.primaryLight} />
                    <Text style={styles.text}>{t('workReceipts.reading')}</Text>
                </View>
            ) : <PrimaryAction label={t('workReceipts.makeDraft')} onPress={() => void go(true)} disabled={!ready} testID="make-draft" />}
            <Text style={styles.small}>{t('workReceipts.draftNote')}</Text>
        </ReceiptFrame>
    );
}

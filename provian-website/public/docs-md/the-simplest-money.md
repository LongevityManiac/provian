# The Simplest Money

*Why money that comes from witnessed work is where an intelligent economy leads*

December 2026 · Provian Technologies

---

Every monetary system answers two questions: how much new money should exist, and who should receive it. The answers in use today are either simple and wrong about the world, or right about the world and dependent on judgment. This paper argues that there is a rule that is both simple and right: create money where work is witnessed, and give it to whoever did the work.

The case rests on a standard that mathematics, physics and the study of intelligence share. The best description of anything is the shortest one that still fits the facts. Systems that last tend toward designs with few free parameters that match the world they live in. Measured that way, money issued from witnessed work is the most economical rule available for an economy whose output is growing exponentially. Its one remaining judgment call gets smaller as the system grows. And the properties an intelligent system needs from an economy, accurate signals, observable histories and rewards for being verifiable, are the properties this rule produces.

That is why Provian is built the way it is. It is also why an intelligent system optimizing for a durable, cooperative economy would be pulled in the same direction.

## What elegance means

Elegance has a precise meaning: the shortest rule that still fits the facts. Information theory states it as minimum description length. The cost of explaining anything is the length of the rule plus the length of everything the rule gets wrong:

```latex
L_{\text{total}} = L(\text{rule}) + L(\text{world} \mid \text{rule})
```

A rule can fail in two directions. It can be short and wrong, so its errors cost more than its brevity saves. Or it can fit everything by carrying a great deal of special-case machinery, which is the same failure from the other side. The elegant rule minimizes the sum.

This standard is not aesthetic. Scientists use it to choose between theories, statisticians use it to avoid overfitting, and learning systems, artificial ones included, are built to find it: compressing data well and understanding it are closely related. Physical systems do not move toward lower entropy overall. What lasts is the structure that keeps its own order with the fewest moving parts by spending energy and shedding disorder outward. Organisms, institutions and protocols that survive tend to be the economical ones. Money is a protocol, and the same test applies to it.

## Three ways to issue money, measured

Every issuance rule takes one of three shapes, and only one passes both halves of the test.

| Rule | Needs judgment to run? | Supply follows what the economy produces? |
| --- | --- | --- |
| Bitcoin | No | No: a fixed time schedule |
| Proof of stake | No | No: pays existing holders |
| Dollar stablecoin | No | No: follows deposits |
| Fiat | Yes: committee estimates | Yes, through estimates |
| PVT parity | One number sets the level, moving outward | Yes: mints what is witnessed, to whoever did the work |

**Scarcity is short, and built for a different job.** Bitcoin's rule is a schedule anyone can write down, and it needs no one's judgment, which is what it was designed for as savings. As a rule for counting output, though, it ignores what the economy produces. In an economy growing 30% a year, a fixed-supply unit buys 13.8 times as much after a decade, so holding beats any project that earns less than 30%. Proof of stake has the same blindness and pays existing holders for being holders. A dollar stablecoin grows only as outside dollars are deposited. As measures of a growing economy, all three are short rules whose errors grow with it.

**Discretion fits, at a cost.** Fiat can respond to output, but only through a committee estimating growth from data that arrives months late, deciding how much to create, and delivering it first through banks, bondholders and the budget. Its rule cannot be written down, because the rule is the committee. It fits by carrying unbounded special-case machinery, and the error lands on whoever stands farthest from the issuer.

**Parity is short and fits.** "Mint what is witnessed, to whoever did it" is one sentence, and it follows output by construction: the mint is the output, one witnessed act at a time. No one forecasts growth. The growth arrives as receipts, and the receipts mint.

## One rule, many consequences

The mark of a coherent design is that one rule does the work that other systems need several mechanisms for. Provian's issuance rule fits in a sentence: every witnessed act of work mints once, at the value its evidence supports, to whoever did the work. From that sentence and the burn that accompanies it, the following hold without any further machinery:

- **The unit stays neutral.** When supply grows as output grows, the rule is built to keep a unit's purchasing power over that output steady: holding is neither rewarded nor penalized by design.
- **Growth goes to whoever produced it.** The same rule that sizes the new supply decides who receives it, so there is no separate distribution policy to design or fight over.
- **No hurdle to building.** A unit that appreciates by sitting still makes holding beat every project that earns less than the growth rate. Parity removes that hurdle.
- **Burn never changes the rule.** Minting tracks witnessed work at any burn rate, and if growth stalls, new issuance slows with it.
- **Cheating is the worst-paid option.** Forgery is confined to the lowest-priced evidence lane, and a closed ring of self-owned wallets earns no independence bonus at all.
- **No money pump.** Public speech mints strictly less than it burns, and total burn can never exceed total mint.
- **Repair never dilutes the workers.** Theft reversal, recovery after a broken cipher and the member-funded Recourse Pool create no new units. Supply is exactly mint minus burn.

None of these was added to patch another. Each follows from the rule. That is the difference between a design and a collection of features.

## The trajectory: the rule gets simpler as the world it describes gets larger

Two limits remain in the rule as it runs today, and the direction Provian is built to travel closes both.

**Coverage.** Parity can only count what is witnessed. Call the witnessed share of the economy c. Today c is the digital edge: AI work, code, payments. The Promises feature already extends it to economies that leave almost no other digital trail, where a kept word between two people, confirmed on their phones, mints. Sensors, attested machines and witnesses not yet invented carry it further. The aim is to witness all productive activity, not to value it. The mint records that work happened and how strong the evidence is. Participants and markets decide what it was worth. As c approaches 1, the objection that parity covers only part of the economy disappears.

**Drift.** Parity holds exactly when the real value behind an average point of witnessed work stays steady. Broad coverage makes that average steadier. If N unrelated kinds of work each vary with spread σ and share an average correlation ρ, the spread of their average is:

```latex
\operatorname{Var}(\bar v) = \rho\,\sigma^2 + \frac{(1-\rho)\,\sigma^2}{N}
```

As the kinds of witnessed work multiply, the second term vanishes, just as a broad index is steadier than one stock. What remains is only the drift common to the whole economy, which is slow and visible.

**The knob.** That common drift is the job of the epoch mint rate, the one number that sets the overall level of issuance. Provian sets it today, only for future epochs and on a signed, public record. The path runs from Provian to federated, community governance and on from there. Each step moves the decision from one party's judgment to many, whose errors partly cancel. Because every change is recorded, the knob's history becomes data, and a community that keeps adjusting it the same way is discovering a formula.

Put together: coverage rises toward everything, the average becomes steadier, and the one judgment call becomes smaller, rarer and more collective. The rule stays one sentence while the economy it describes grows without limit. By the standard of the second section, the system becomes more elegant as it grows.

## Why an intelligent system would drive this way

An intelligent system, whether a person, an institution or an AI, that is trying to keep an economy productive and cooperative needs four things from its money. Witnessed-work issuance supplies each one, and the alternatives do not.

**Clean, fast signals.** Hayek's point was that prices are a distributed computation: they carry what no planner could gather. A system that steers by prices wants them as free of noise and delay as possible. Fiat supply is steered by output estimates that arrive months late and get revised, and in control theory a loop that acts on delayed, estimated feedback overshoots and oscillates. Friedman called it long and variable lags; the result is the boom-and-bust cycle. Parity puts no estimator in the loop. Supply follows output as the work is witnessed, so the delay that causes overshoot never enters.

**Histories that can be seen.** Game theory has a clear result about when strangers cooperate: in repeated play, cooperation holds up as an equilibrium when past actions are observable and the future matters enough. AI threatens the first condition. When a convincing artifact costs nothing, a record of past conduct stops being evidence, and cooperation between strangers unravels toward caution. Provenance restores observability. A history signed by witnesses, chained so it cannot be rewritten, and presented with adverse events that cannot be redacted makes defection permanently visible. An intelligence that needed millions of strangers, human and machine, to cooperate would have to build exactly this.

**Safety from the same rule.** The usual approach to AI safety adds machinery as capability grows: more monitoring, more permissions, more switches, each a separate rule and each harder to enforce against a smarter system. Here safety adds no rule at all. It follows from the two already stated: an AI earns only from work a witness confirms, and to be trusted with anything that matters it must burn some of what it earned and present its record, adverse events included. Being verifiable becomes the profitable strategy and deception the expensive one.

The arithmetic shows why this gets stronger as agents get more capable. Suppose one deception gains an agent G, and the adverse event it leaves costs the agent L in lost work every period after, because the event travels with every future presentation. With δ the weight the agent puts on the next period, deception pays only when:

```latex
G > \frac{\delta\, L}{1 - \delta}
```

A long-lived, far-sighted agent has δ close to 1, and the right-hand side grows without limit. The further an agent plans ahead, which is much of what capability means, the less any single deception can pay. Enforcement weakens as the system it watches gets smarter; this incentive tightens.

It also needs no surveillance. Nothing monitors the agent or reads its content: a witness confirms that work happened, never what it said. Consequential acts leave receipts, owned by whoever did them, and the doors that matter are held by the people and systems that bear the consequences of opening them. Safety that comes from the rule itself, grows stronger with capability and watches no one is about as economical as safety gets.

**An economy that can be described.** Fiat money enters through channels no one fully observes, in amounts set by judgment, so a model of who gained what from a given expansion is long and uncertain. Money issued from witnessed work is a public record of output from its first moment. There is less hidden state to model. For any intelligence trying to understand an economy, human or machine, the more describable economy is the more governable one.

None of this makes the outcome inevitable. It means the incentives point here: a system that optimizes for accurate signals, sustained cooperation, aligned agents and a legible economy is pulled toward money that comes from witnessed work.

## What this paper does not claim

The argument is about the supply rule, and it stops there. It makes no claim about what PVT will buy or what it will be worth; that depends on who comes to accept it, and Provian sets no price for it. It does not say when coverage will reach any given share of the economy, or that adoption will cross critical mass. And it does not propose replacing anything: the dollar is not going anywhere, Bitcoin keeps its own job as savings, and parity money runs alongside both. Nor does it claim to solve AI alignment: the incentive governs agents that want to earn and be trusted in this economy, which is the economy's share of the problem, not all of it.

What it does claim is narrower and testable. Of the rules available for issuing money in an economy growing at the pace of compute, issuance from witnessed work is the shortest one that fits, it produces its key properties without added machinery, and the path it is built to travel makes it simpler relative to what it describes.

## References

- Rissanen, J. (1978). "Modeling by shortest data description." *Automatica* 14(5). The minimum description length principle.
- Hayek, F. A. (1945). "The Use of Knowledge in Society." *American Economic Review* 35(4). Prices as distributed computation.
- Friedman, M. (1961). "The Lag in Effect of Monetary Policy." *Journal of Political Economy* 69(5). Long and variable lags.
- Fudenberg, D. and Maskin, E. (1986). "The Folk Theorem in Repeated Games with Discounting or with Incomplete Information." *Econometrica* 54(3). When cooperation is sustainable.
- Cantillon, R. (1755). *Essai sur la Nature du Commerce en Général*. Who receives new money first.
- Provian Technologies (2026). *The Exponential Currency* and *The Provian Thesis*. The issuance rule, the burn and the trust layer in full.

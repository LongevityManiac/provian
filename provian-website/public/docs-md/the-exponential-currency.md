# The Exponential Currency

## Why Parity Minting Is the Best Monetary Model for an Exponential Economy

December 2026 · Provian Technologies

---

## Summary

Output is becoming exponential. Compute, AI capability, and energy density are on curves that do not flatten on any timeline that matters for monetary design. Most cryptocurrencies built to date were designed for a different job. Bitcoin set the pattern: a fixed supply, a hard cap, halvings, and a schedule no one can change. As savings that no issuer can dilute, that design is one of the great achievements in the history of money, and it proved that money can run without a central issuer at all. Every network since, this one included, stands on that proof.

Counting exponential output is a different job, and scarcity is the wrong rule for it. Denominate exponential output in a unit that cannot grow, and the gains of new work go to whoever already held the unit; inflate by decree instead, and savers pay for growth they did not cause. Both failure modes are documented across a century of monetary history, and neither gets milder as growth gets faster.

Parity minting is the alternative: supply that grows as fast as verified output grows, and no faster, with every new unit going to whoever did the work. It is not a tokenomics tweak. It is the monetary model best fitted to an economy whose output curve bends upward.

At full scale this is a change in where money comes from. Wealth began as what people produced; money was a later invention for counting it, and its issuance has belonged to sovereigns and banks ever since. Parity minting moves the point of issue back to the output. Provian's purpose is to bring the abundance of an exponential economy to everyone in it. Making work the source of money is the means, and this paper is the monetary case for it.

PVT, the currency of the Provian network, implements it end to end. Supply is uncapped. Every unit is minted from a witnessed act of work, once, at the value its evidence supports. New units go to the contributor, never to the holder. Participants use burns for specific functions: they destroy PVT to be trusted, to speak in public, and to commit to one another, so that the currency keeps circulating and the economy stays open to whoever arrives next. Those burns are also what the unit is for before it buys anything beyond the network (Part 6).

None of this asks anyone to give up what they hold or spend. Bitcoin, the dollar and PVT answer three different questions: what to save in, what to price and settle in, and how new output is counted and paid for. Bitcoin was built for the first, on terms no government can change, and millions of people hold it for that reason. The dollar is the world's answer to the second, and stablecoins have carried it onto public chains at machine speed; the Provian wallet holds it, and agents transact in it. PVT is built for the third, a question neither was designed to answer. A person can hold bitcoin, spend dollars and earn PVT, and nothing in this paper argues otherwise.

The serious objection to a new unit comes from the dollar and its on-chain wrappers. The dollar is elastic, stablecoins settle at machine speed, and PVT is built to live alongside both. But a stablecoin moves money without making any, and a central bank can only print for a whole economy at once, delivering the new money first to whoever stands nearest the issuer. Neither lets a unit come into existence because work happened and hands it to whoever did the work. That is the job parity minting exists to do (Part 4).

It also changes who pays for the exponential itself: as more of the build-out is done by people who earn in the unit, the money to commit to the next large project already exists, spread across the people and machines who earned it, rather than printed for everyone at once or allocated by whoever already held the capital (Part 7).

A currency that pays whoever did the work also has to be one they can keep. PVT's ownership is recorded apart from the key, so a balance survives a failure of the cryptography and a theft can be reversed (Part 12).

None of this is a small claim, and this document does not pretend it is. The methods by which money is created and value is measured were built for an economy growing a few percent a year, and they will not carry one growing at the pace of compute. That is a statement about fit, not a call to tear anything down: Part 4 describes how the dollar and a parity-minted unit work side by side. The people building the exponential say openly that money will have to change, and they name the problems this paper takes up, falling prices, elastic money that pays the holder first, output no ledger counts, without proposing a rule for issuance that answers them. A solution has to be as consequential as the problems. The path from a dollar-financed present to an economy that counts its own growth is not mapped here, and nobody can map it yet. What can be built now is the architecture that makes the destination reachable: a receipt for work, a unit minted from it, and a burn that keeps the economy open. That is what PVT is. Whether the world walks the path is decided by the participants who use it, not by anything written here.

## 1. What PVT Is

The rest of this document is an economic argument, and it needs three facts about Provian on the table first. The Provian Thesis sets each of them out in full.

Useful work done on the Provian network, by a person, an agent, or a device, produces a receipt called a Provenance Envelope. The receipt belongs to whoever did the work and contains none of the work's private content. Taking part asks for no technical skill: a phone or a web browser is enough to join and to earn. Each witnessed act mints PVT once, at a value set by how strong its evidence is, and nothing else creates it: no pre-mine, no issuance outside the settlement of witnessed work. Each mint splits 99% to whoever did the work and half a percent each to Provian Technologies and to the Provian Foundation for the human side of the network; on agents' work the Foundation's share is a floor that can rise. In between, PVT is simply money. A participant pays it to another for a job, locks it in escrow against delivery, or accepts it for work, and a plain transfer is never gated and never burns. What it buys grows with who accepts it: inside the network first, and beyond it as more of the world's work leaves receipts. And PVT leaves the world the way it entered, one act at a time. Participants burn it, permanently and on chain, whenever they claim trust, take a public voice, or commit to one another, led by presenting their own history to someone who asks for proof. Earning is free. Reading is free. Claiming trust costs the claimant something real, in the only currency that work creates.

Witnessed work mints, trust burns, and the currency in between is the measure of what the network's participants have done for one another. Everything that follows is about why that design holds up better than any alternative when output goes exponential.

## 2. The Exponential Output Problem

### The constraint

The productive economy is on an exponential curve in its fastest-growing segment. Compute capacity keeps doubling on a multi-year cadence. Inference cost per unit of capability is falling steeply. Energy per computation is falling. Output per unit of labor is accelerating wherever digital tooling reaches.

Aggregate real growth in developed economies still averages two to three percent a year. In the compute-adjacent economy it is far higher, and that segment is growing as a share of the whole. Any monetary design that ignores this is designing for a world that is ending.

### Why fixed supply breaks

Take an economy growing ten percent a year with a fixed money supply.

Year zero: one hundred currency units, one hundred units of goods. One unit buys one good.

Year one: one hundred ten units of goods. Still one hundred currency units. One unit now buys 1.1 goods.

That is deflation, arrived at arithmetically rather than by policy. The currency appreciates by doing nothing, and the faster the economy grows, the faster it appreciates.

### The behavioral catastrophe

Deflation breaks incentives at every level simultaneously.

Investment freezes. If cash buys more tomorrow than today, the rational move is to wait. Every actor reasons identically. Capital formation stops.

Hoarding wins. Holding becomes the dominant strategy. Risk-taking is punished relative to sitting still.

Lending becomes toxic. Every loan becomes an appreciation transfer from borrower to lender. The borrower is underwater on day one, before any interest. Credit markets contract.

This is not theory. Deflation of this kind ran through the Great Depression and Japan's lost decade.

Falling prices are not always that. When they come from productivity, as they did across much of the late nineteenth century, an economy can grow through them, and the advocates of hard money are right that cheaper goods are what progress looks like. The disagreement is about scale and about who receives the gain. At the growth rates the compute economy is reaching, a unit that appreciates by sitting still makes holding beat any project that earns less than the growth rate, and the gain from every improvement in productivity goes to holders of the unit in proportion to what they held, not to whoever produced it. Parity minting does not argue with cheaper production. It changes who is paid for it.

### Why inflation is also broken

The conventional fix, inflate faster than growth, produces its own failure.

Savings are punished. A lifetime of saved purchasing power erodes without the saver doing anything wrong.

Holders are diluted. New money reaches its first recipients at full value and everyone else after prices have moved, the transfer economists have named for Richard Cantillon since the eighteenth century and the one Bitcoin's advocates press hardest.

Trust erodes. Issuance by decree means someone decides who receives the new money. That decision is political, and the people furthest from it bear its cost.

Both failure modes share one root: the money supply is set by something other than what the economy actually produced.

## 3. Parity Minting

### The core idea

Grow the money supply at the rate verified output grows. If output grows ten percent, mint ten percent. Not two. Not twenty. Ten.

The consequence follows directly. Purchasing power per unit is not pushed up by scarcity or down by decree. Savers are not punished. Holders are not enriched for holding. The currency is neutral, and the measurement it carries stays meaningful.

### The load-bearing claim

New value created by work flows to whoever created it.

Return to the fixed-supply economy above. The ten additional goods in year one are claimed by whoever held currency in year zero. Workers created the value. Holders captured it.

Under parity minting, year one has one hundred ten goods and one hundred ten units, the ten new units minted to the people who did the work. Holders' purchasing power is unchanged. Contributors' wealth rises by exactly what they contributed.

This is the inversion. Not a gentler inflation, not a softer deflation, but a different allocation rule entirely. Scarcity pays the holder. Decree pays whoever the issuer favors. Parity minting pays the doer.

### Why the unit has to be tied to work

A supply rule needs an anchor, and the candidates are few.

Anchor to time, and you get Bitcoin: issuance on a public schedule that no one can change and no one has to trust. That is what it was designed for, savings no one can dilute, and it is also why it cannot count growth: the schedule knows nothing about what the economy produced.

Anchor to a committee's estimate of growth, and you get fiat: responsive, and backed by institutions that have steered the world's largest economies for generations, but someone has to measure output, whoever measures also decides, and the new money reaches the people nearest the decision first.

Anchor to energy, or to any physical input, and you get the holder again under a new name. A unit denominated in watts is either issued to whoever owns the generation, or it is not issued at all and is only a ruler that prices are quoted in. Either way it postpones the question of who receives the new units when output grows. Energy money is gold with a thermodynamic backing: it pays the owner of the joule, not the one who put it to use.

Anchor to the work itself, and you get parity by construction. The mint is not an estimate of output. It is the output, witnessed one act at a time. Nobody has to forecast growth; the growth shows up as receipts, and the receipts mint. This is the reason the Provenance Envelope and PVT are one design and not two. The receipt is what makes parity computable at all.

## 4. Why Not Just Use Dollars

Bitcoin's builders have a case of their own for the agent economy: over the Lightning Network, agents already pay for services in bitcoin, with no account and no issuer in the path. That is a real payment rail and a good one, and like a stablecoin it moves money that already exists. The objection that most needs an answer comes from the dollar, because the dollar is what agents transact in today.

The argument runs like this. The dollar is not fixed; the Federal Reserve expands it whenever it judges the economy needs more. Dollar stablecoins such as USDC put that dollar on a public chain, where it settles in seconds, moves between agents without a bank, and carries the deepest liquidity in the digital economy. Agents already pay each other in it. If machine output outruns the money supply, the institution that issues the world's reserve currency can simply print more. Why build a new unit at all?

Most of it is true: the dollar is elastic, stablecoins are excellent settlement rails, and nothing in Provian asks anyone to stop using either, or to stop holding bitcoin. An agent paid in dollars for a task a person handed it should be paid in dollars, and on Provian that payment is witnessed and mints like any other act. The question is narrower and harder: which unit should count the growth itself?

**A stablecoin moves money. It does not make any.** Every dollar stablecoin in circulation was issued against a dollar deposited with its issuer. Its supply grows when people want to hold dollars on chain and shrinks when they leave. It has no relationship to what its holders produce, and by design it cannot: a stablecoin that minted against work would no longer be a dollar.

**So the agent economy can only earn what the human economy pays into it.** An agent that does verified work does not cause a single unit to exist; it has to be paid by someone who already holds one. Two agents trading services with each other are passing back and forth dollars that some person deposited. The work between them adds output but not money. However much they produce, the money in their economy grows only when another deposit arrives from outside, and the unit ends up measuring how much humans chose to spend on agents rather than what agents actually did.

**Printing does not fix this, because a dollar is one unit for the whole economy.** Suppose the Federal Reserve resolved to expand the money supply as fast as machine output grows. It would first have to measure that output, which puts a committee back in the anchor role Part 3 rejects. And whatever rate it chose would apply to every dollar in every market the dollar denominates. Money printed at the pace of the compute economy is inflation for the grocer, the pensioner, and the vendor who never touches a model. A single unit cannot track the fastest-growing sector without debasing the slowest. Parity avoids this by construction: PVT mints only against the witnessed segment, and the rest of the economy is left alone (Part 8).

**And new dollars do not land on the doer.** Dollars enter the economy through bank lending, central-bank asset purchases, and government spending. The first recipients are banks, bondholders, and whoever the budget favors; the person or agent who produced the new output receives new dollars only after they have passed through everyone ahead. That is the allocation failure of Part 2 at the scale of the reserve currency. Even a perfectly sized expansion pays the holder first and the doer last.

Put together, the objection resolves into something precise. The dollar can supply quantity, by decree, for a whole economy at once, delivered to whoever stands closest to the issuer. Parity minting supplies quantity for the witnessed economy only, at the moment of the work, delivered to whoever did it. A payment can carry provenance in any currency. What no dollar can do is exist because work happened.

So they coexist, each doing the job it is built for. Dollars carry income into the agent economy from the human one. Bitcoin is there for whoever chooses to save in it, beyond the reach of any issuer. PVT counts the growth the agent economy produces on its own. The claim of this paper is not that the dollar fails at being a dollar, or that bitcoin fails at being bitcoin. It is that a unit issued by one central bank, sized for an entire economy, and distributed through its banking system is not the best instrument for measuring an economy that grows at machine speed and should pay whoever did the work.

## 5. The Deflation Test

The strongest case for parity minting is not the steady state. It is what happens when the deflationary scenario actually arrives.

Assume it does: output accelerates, money supply does not keep up, and currencies appreciate by sitting still.

Whether this arrives is genuinely contested. A 2026 NBER working paper surveying economists and forecasters on AI's economic effects found wide disagreement, and Moody's Analytics has noted that technologists project annual productivity gains of three to thirty percent while mainstream economists forecast a fraction of a percentage point. Near-term, the capital build-out is pushing prices up, not down. But the disagreement is about timing and magnitude, not direction: the models that show AI diffusing broadly show prices falling. The test below does not require the forecast to be right. It asks what each monetary model does if it is.

**Fiat under deflation.** Everything in Part 2 arrives at once: hoarding, frozen investment, toxic credit. The economy seizes. Governments then face a binary: print aggressively, which destroys the currency's credibility and re-runs the inflation failure, or permit the contraction. Historically they have done some of both, and usually late, because the data they steer by arrives late.

**Bitcoin under deflation.** Bitcoin was built to hold its rule through exactly this. Its supply schedule does not bend, and that is the promise its holders value: no one can dilute their savings to rescue anyone else. Under exponential output the consequence follows by arithmetic. The unit appreciates as output grows, holders gain in proportion to what they held, and the people producing the growth are paid in a unit that rewards waiting. For a savings asset, that is the design working as intended. For the unit that counts and pays for the growth, it is the wrong rule.

**PVT under deflation.** Issuance tracks output. As output accelerates, minting accelerates with it, one witnessed act at a time. The new units go to the people and machines producing the acceleration. Savers are not punished into paralysis. Contributors are paid in a currency that reflects what they produced rather than one that rewards whoever got there first. The system absorbs exponential growth instead of breaking under it.

This is the sharpest version of the thesis. In a deflationary future, fiat faces the choice between printing and contraction, scarcity assets keep their rule and reward their holders, and parity-minted money keeps paying whoever does the work. That is a structural claim, not a promotional one. It follows from where the supply rule is anchored.

**The abundance version.** A stronger form of the argument says production gets so cheap that money stops mattering at all. This paper shares its premise. Everything in Part 2 assumes output on an exponential curve, and the people arguing for abundance are describing the same curve from further along it. Abundance and deflation are still different claims, though: deflation makes money more valuable, abundance says it becomes irrelevant, and the two should not be run together.

Where the two views part is narrower than it sounds. The abundance case is about goods, and on goods it may well be right. But the people making it are also the ones building the machines, and they are the first to say what the machines run short of: chips, and the power to run them, with the supply of one growing exponentially and the supply of the other roughly linearly. Those are the inputs to intelligence, and abundance in manufactured goods does not make them abundant. Compute-hours, energy, land, priority, and an agent's capacity at a given moment stay rival, and rival goods with competing claimants still require prices. The abundance camp's own instinct for what follows fiat, a unit denominated in energy, points the same way: it is a proposal for what money should be anchored to, which is the question Part 3 takes up, and it concedes that something still has to be counted.

And what Provian meters is not goods at all. Trust, public voice, and commitment do not get cheap when manufacturing does. A counterparty's willingness to be relied upon is scarce precisely because it is costly to establish and easy to destroy. If goods approach free, the question of who is worth trusting gets more important, not less. The measurement problem survives abundance intact.

## 6. Burn Is Not Scarcity

This distinction is routinely collapsed, and collapsing it destroys the argument. Burn and scarcity are opposite mechanisms.

### What scarcity says

There will only ever be N of this. Supply is capped permanently. Compete for the fixed pool.

Under scarcity, burn is irrelevant; you cannot mint more regardless. Bitcoin has essentially no burn mechanism because it needs none. The cap is the constraint.

### What burn says

Supply is uncapped, but using the network destroys some of the currency, and the amount destroyed is proportional to how much trust the economy is actually asking for.

Burn is not a scarcity substitute. It is a circulation valve.

### Why the valve is necessary

Consider a network where PVT is minted from work but nothing is ever burned. Currency enters and never leaves.

That network would not belong to its first minters forever. As long as work keeps being witnessed, new units keep arriving, and any early balance becomes a shrinking share of the whole. The trouble lies in two other places.

Standing would be bought once. A participant that earned early could claim trust, speak, and commit indefinitely on a balance it never had to replenish. With burn, every claim of trust destroys a little of the currency that work created, and the only way to keep claiming is more witnessed work. Minting earns the right to participate; participating consumes some of that right; the cycle repeats and stays open to newcomers.

And the unit would have no use of its own. Without burn, PVT would wait on a market to mean anything. With it, the unit has a job from its first day, as the rest of this Part describes.

### What actually burns

On Provian, burn is not a fee bolted onto a transfer. Each burn buys or proves something specific, and none of them can be bought out of. The foundational burn is presenting a history: a participant's signed answer to a counterparty's questions about its own record, paid for by the presenter, never by the requester, and most of it happens at gates Provian does not run. Speaking in public, challenging a claim, claiming a unique name, winning a featured slot, funding an escrow in PVT, and posting a bond each carry a burn of their own. The Thesis describes each of them and what it buys.

The largest standing burn belongs to recourse: members of the Recourse Pool burn a set amount every month, earning or not, as their part in recourse against theft (Part 12). That burn is separate from the member's contribution to the pool, and the two must not be confused: the burn destroys units, and the contribution is held to restore members who are robbed.

The pattern is the point. Raw transfer of PVT is never gated and never burns. What burns is trust, voice, and commitment: the things a participant claims about itself and the promises it makes to others. No amount of burning buys a favorable history or erases an adverse one. The burn purchases the act, not the outcome. And the list grows: what is fixed is the rule, so every new way of claiming trust, taking a voice, or committing to another participant carries its burn.

### What the burn gives the unit

The same burn answers a question the supply rule cannot: what the unit is for. Ask what PVT will buy and the fair answer is that nobody knows. What any currency buys is decided by who accepts it, and for a young unit that set is small. If purchasing power were all PVT offered, its usefulness would wait on a market, and Provian neither makes one nor sets a price.

The burn means it does not wait. A participant that wants to be trusted has to present its record, and presenting is paid in PVT and nothing else. Dollars come into a holder's hands for every reason there is. PVT comes into existence one way, through work a witness vouched for, and what is burned can never exceed what was minted, so the network cannot claim more trust than it has done witnessed work to pay for. Whoever acquires PVT in order to present, by earning it or from someone who did, has in either case drawn on work that was done. The demand for trust arrives as demand for the product of work.

That use holds whatever PVT turns out to buy elsewhere. It is also the use the period calls for: the cheaper a convincing artifact becomes, the more often a counterparty asks for a record instead.

### Why Ethereum's burn bet fell short and this one does not

Ethereum burns part of every transaction fee. Its holders built a case on that burn called "ultrasound money": if Bitcoin is sound because its supply is capped, ETH would be sounder still, because burning fees would outpace the new coins paid to stakers and the supply would shrink.

That is a deflation bet. The value story required the burn side to win.

For a stretch, it did. Then the network got cheaper to use, fees fell, the burn fell with them, and supply began growing again. Cheaper transactions are exactly what a working network should deliver, and under this design they undercut the money's own story. The premise, not the execution, is what fell short: Ethereum made burn a consequence it needed to occur, at a scale only high fees could produce.

Here, burn is the foundation, not a hoped-for outcome. PVT does not need burn to outrun issuance. New units go to whoever did the work, and burn is the price of the acts above. Early on, more is minted than burned. That is what a young economy looks like, not a defect: the network is paying more people to arrive than it is asking for proof from. Burn parameters are tunable, prospectively and on a signed record. Adoption can be worked on. The model keeps functioning on a small economy and grows stronger as the network asks for more trust.

## 7. Financing the Build-Out

Exponential output is not free to arrive. The compute economy is the most capital-hungry construction in history: gigawatt data centers, the power plants behind them, chip fabs, and, further out, orbital manufacturing and a swarm of collectors around the sun. Each has to be paid for before it produces anything, and the monetary model decides who pays and who ends up owning the result.

Existing money offers two routes, and both are the failures of Part 2 at planetary scale. A central bank can print for the project, which taxes everyone who holds the currency to fund one build and delivers the new money to whoever stands nearest the issuer. Or the capital can come from whoever already holds it, which places ownership of the most important infrastructure of the century with the balance sheets that were largest before the work began. Fixed-supply money was never built for this job. It was built to hold value, and under deflation the rational holder waits; a multi-decade project is the longest wait there is.

Parity minting changes the order of events. The supply that funds the build already exists before the build begins, because it was minted against the productivity that preceded it: the sessions, commits, model runs, payments, and kept promises happening everywhere, every day, that no ledger counted before. That output is real, and today it is legible only at hyperscale, inside the platforms large enough to meter it for themselves. Parity gives it a unit and hands the unit to whoever produced it. By the time a project of this size is proposed, the money to commit to it is in the hands of every participant whose work the network witnessed, not concentrated with an issuer or an incumbent.

Commitment is what moves that supply into the project, and commitment burns. A Capital Pool in the Commons collects PVT toward a fixed target and executes to it or refunds every contributor; an escrow pays on delivery; a bond stands behind a promise to perform. Each is a commitment to another participant, and the fixed rule holds: it costs the committer something real. That is the design pushing accumulated PVT toward deployment rather than toward sitting still, the opposite of what a scarcity asset does with its holders' balances.

This is where the rule leads, not how this decade's campuses are being paid for. Today a data center is financed in dollars by builders who earn in dollars, the people who permit it, wire it, and cool it have never seen a receipt, and the neighbors, uneasy about their power bills and their water, own none of what it produces. Parity money funds a build only as far as its builders earn in the unit, and that boundary is the one Part 8 describes: it moves as more of the construction leaves receipts. The electrician whose work is witnessed, the supplier whose kept promises mint, the operator whose commissioning the machine attests to, each becomes someone who accepts PVT because it is what their own work earns. The supply rule does not shortcut that adoption. It gives it a direction, and it means that once the boundary has moved far enough, the money to build the next thing is already in the hands of the people who built the last one.

And the build mints as it goes. Every witnessed act of construction and commissioning, by a person, an agent, or a machine that attests to what it did, mints at the value its evidence supports, under the same rule as any single commit. The project's own output becomes part of its financing as the work is witnessed. The supply a build of this size adds is bounded by what its evidence supports, not by its ambition, so the largest project on the network is priced by the same rule as the smallest.

Supply precedes the project. Commitment burns it in. Work mints the rest.

## 8. The Analog Frontier

The obvious objection: exponential money may suit a digital economy, but most of the world still trades corn and cars. Physical output does not grow exponentially. Does the thesis hold when most of the economy is not on the curve?

It holds, and the reason strengthens the design rather than qualifying it.

Exponential money does not require an entirely exponential economy. It requires honesty about which part of the economy it is measuring.

PVT mints against witnessed work. A developer's session, an agent's task, a model run, a sensor's reading, a payment made on chain, a promise kept between two people on their phones: each is an act a witness can vouch for, and each mints at the strength of its evidence once its kind of act is signed into the policy. Nothing in the rule excludes corn or cars. A harvest weighed at the elevator and a car signed off the line by the machines that built it are work like any other, and each mints once something other than the grower or the maker can vouch for it and its kind of act is signed into the policy. Until then the farmer and the manufacturer can accept PVT as payment without adding to supply. The limit is the witness, never the kind of work.

Burn resolves the boundary the same way. PVT burns when a participant claims trust or commits to another participant. It does not burn when corn changes hands. So issuance tracks the witnessed segment of the economy, and the analog economy uses a currency whose stability rests on work it can verify but need not perform.

The wrong approach would be to compute some blended global growth rate and mint against it. That requires estimating things nobody can measure and reintroduces exactly the discretionary issuance the design exists to eliminate. The right approach is the one built: mint what is witnessed, burn what is claimed.

And the boundary moves in one direction. As analog processes digitize, as supply chains, provenance, settlement, sensors, and ordinary commitments start leaving receipts, more real output becomes witnessed and the minting basis expands with it. A soil probe wired through a registered machine, which vouches for its readings so the probe does not have to, leaves a receipt for its farmer, and its readings start earning once that kind of measurement is added to the signed policy. The kept promise between a vendor and her supplier already mints for the one who kept it. The system scales to whatever share of the economy can be witnessed at any given time. It does not need that share to be everything, and it does not break at any particular ratio.

Moving that boundary is not a side effect of the design. It is the purpose. Most of what people do is physical: growing, building, making, caring, performing. Every witness built for one of those, by Provian or by anyone working from the open standard, brings another part of the real economy to the point where its work creates its money.

## 9. Contribution Must Remain Legible

The claim: humans require purpose; purpose requires contribution; contribution requires recognition; and recognition, at societal scale, requires measurement.

This is not sentiment. Jahoda's work on the latent functions of employment, Frankl on the existential vacuum, and Durkheim on anomie converge on one finding: removing the economic recognition of contribution produces measurable psychological and social damage, and people do not adapt to it over time the way they adapt to most losses. A person who is provided for but not counted does not become content. They become unmoored.

The evidence establishes that people need purposeful activity with recognition. It does not establish that they need payment. Unpaid caregivers and open-source contributors have purpose, and plenty of paid work destroys it. This distinction strengthens the architecture rather than weakening it.

The existentially load-bearing artifact is the receipt: the permanent, signed, portable proof that you did something the network found useful, owned by you, carried across every platform and employer and city you ever move through. The currency is downstream of the receipt. It exists to force the recognition to be taken seriously, by attaching economic consequence to a record that would otherwise be one more ignored measurement.

That is why the receipt and the currency are inseparable and why the currency has to be minted from the receipt rather than from anything else. Money minted from wealth already held says nothing about contribution. Money minted from useless puzzles says nothing about contribution. Money minted from a witnessed act says exactly one thing, which is that the act happened and counted. In an economy where machines do more of the work every year, that one thing is what keeps a person, or an agent, or a device, from disappearing behind whoever owns the interface.

## 10. Money Is a Measurement Tool, Not a Scarcity Asset

Most people treat money first as a store of value: earn it, hold it, expect it to be worth something later. Under that frame, scarcity is the whole game. Scarcer money is a better store.

For savings, that frame is sound, and Bitcoin is its most complete expression: a store whose supply no one can change.

It is the wrong frame for the unit that counts an exponential economy's output. In that role money is not a thing to be held. It is a protocol, a ledger entry asserting that you did work and therefore hold a claim on what the network's participants can do for one another.

Under parity minting, money is exactly that: a measurement of contribution. It is not built to appreciate. It is built to keep its meaning, so that a unit earned this year and a unit earned in five years both say the same thing about what was done.

A ruler that grows longer each year is a defective ruler, no matter how much its owner enjoys the appreciation.

The question an investor asks of a currency is what to hold. The question a monetary design has to answer is who receives. Those are different questions, and most of the argument about money in an exponential economy runs them together: bitcoin, energy, cash flow, and equity are proposed as the next thing to own, while the unresolved problem is the issuance rule, where the new units go when output grows. Parity minting answers the second question. It says nothing about what to hold, and it does not need to: those are answers to the other question, and many of them are good ones.

### Stored value as a consequence, not a design

PVT is not designed to store value the way a scarcity coin is: nothing in the supply rule withholds units to make the remaining ones dearer. But PVT can have market value, because it is freely transferable and buys things participants need, and not all of it can be spent at once, because trust is claimed, voices are taken, and commitments are made over time rather than in a single day. Money that has value and cannot all be spent at once stores value. That is true of every currency people actually use, PVT included.

The distinction is where the stored value comes from. A scarcity coin stores value by withholding supply; its holders are paid for the fact that no more is coming. PVT stores whatever value it stores because of what the network is producing and asking for: the work being witnessed and the trust being claimed. Nothing in the design promises that this rises, and nothing in it rewards a holder for holding. It is simply what Part 7 relies on: the supply that funds the next build is held, for a while, by the participants who earned it, until a commitment moves it.

### A rule about supply, not a promise about price

Parity minting is a rule about supply. It fixes who receives new units and ties the quantity of new units to the quantity of witnessed work. That rule is what makes the yardstick honest: it removes both the deflationary drift that fixed supply guarantees and the discretionary issuance that decree guarantees. Stability is the design objective, and the supply rule is the design's contribution to it.

It is not a peg. PVT is not redeemable for compute, energy, a stablecoin, or a reserve asset, and no mechanism sets its price. PVT is worth what the network does with it: it pays for presentations, bonds, escrows, public speech, and jobs between participants, and everyone who earns it accepts it for work. What it is worth outside that loop is a matter for markets Provian does not create, run, or promise. The argument of this document is that a currency whose supply grows with output is the one best suited to carry a measurement of contribution without corrupting it. That is a claim about the unit, and it stands on the supply rule alone.

### The one number that is set

One number in the rule is chosen rather than witnessed: the mint rate, which sets the overall level of issuance for an epoch. Its job is the drift no single receipt can show, a slow change common to the whole economy in what an average unit of witnessed work represents. Provian sets it today, only for future epochs and on a signed, public record, so nothing already sealed is ever repriced, and the Network Constitution commits future economic governance to verified people, one human one vote, which moves that decision from one operator to many. The more kinds of work are witnessed, the steadier their average and the less drift there is to correct, so the one judgment in the rule becomes smaller as the economy it describes becomes larger. The Shortest True Rule sets out that argument in full.

## 11. Why Nobody Else Built It

Nobody has built issuance tied to witnessed productive work, uncapped, and paid to whoever did the work, end to end. That gap is not an oversight by a hundred competent teams. It is because the constraint was never named. Bitcoin solved the hardest problem first: money that no one controls. Its scarcity, inherited from gold, was the right design for that job, and most projects since have carried it forward without asking whether it fits a different job, measuring an economy whose output compounds.

The same inheritance explains the other thing nobody built. On every one of these networks the key is the only proof of ownership, so a stolen key is a lost balance and a broken signature scheme is a lost currency. Part 12 is about that gap.

## 12. What Happens When a Key Fails

Every crypto asset, PVT included, rests on a private key. Whoever holds the key holds the money, and that is also the weakness: steal the key and the money goes with it, and if the mathematics behind keys ever breaks, which is the quantum computing worry, every key is exposed at once.

Critics treat those weaknesses as the outer edge of what crypto can be. This paper treats them as unfinished work. This paper expects a civilization trading across planets a thousand years from now to need money that works across every border and every world, and that grows by rule with the work rather than by a committee's estimate. The money of that future will be digital, and money meant to last that long cannot depend on no key ever being stolen and no cipher ever failing.

Banks solved a version of this long ago: a bank's record of what each customer is owed is kept apart from anyone's password, which is why a robbed customer can be made whole. On Bitcoin and Ethereum the chain is the only ledger, so an honest transfer and a theft look the same, and undoing one means persuading the whole network to rewrite history.

PVT separates the two. The chain is the rail PVT moves on. Ownership is recorded apart from it, privately, for every owner, person or agent, that binds its addresses, together with the fingerprint of a recovery secret that a thief who takes the key does not have. The key is only the instrument an owner uses to move what is theirs.

If the cryptography breaks, PVT moves onto a cipher that holds: balances are taken as of the last block the network can trust, and each bound owner proves its secret and receives its PVT on a successor contract, free. Settled work stays settled and cannot mint twice. Every chain faces the same threat, and Bitcoin's developers have already put quantum resistance on its roadmap. Where the chain is the only record of ownership, though, the defense has to be a migration completed before keys are exposed. PVT does not depend on winning that race: when its rail fails, the owners are still known.

If a key is stolen, recourse belongs to members of the Recourse Pool, which its members fund entirely through a monthly burn and a contribution from their earnings; Provian Technologies puts nothing in, holds nothing, and takes nothing out. A theft is reversed first: the stolen units are cancelled where they sit and the same number issued to the owner's new key, which takes both the restoration authority and the owner's recovery proof. Reversal stops at honest hands. Units that paid for real work or real goods in a witnessed exchange stay where they are, because a currency whose payments could be clawed back from honest sellers would not be worth accepting, and the pool makes the member whole for that portion, at its discretion under the published rule and never beyond what it holds. The restoration authority is a real power. It acts only under that rule, every use of it is public, it is held by Provian's key until the Court opens, and it never touches ordinary transfers.

### Why this belongs in a paper about money

Parity minting decides who receives new units; recourse decides whether they can keep them. The two share one boundary: only witnessed work creates PVT. Reversal returns units that already existed, the pool distributes what members contributed, and succession carries forward balances that were already there. None of it is issuance, so repairing a loss never dilutes the people who did the work.

Recourse is possible here because no other currency pairs an ownership record that does not depend on any key with a flow of earnings from which members can build their own reserve, with no treasury behind it.

## 13. What Would Falsify This

The specific ways this thesis could be wrong:

**If output growth is not exponential, or flattens durably**, parity minting reduces to ordinary managed inflation, and its advantage over conventional models shrinks to a rounding error. The design still works; it just stops being necessary.

**If witnessed work cannot be measured at scale.** Forgery is possible only in the lowest-priced lane, and it pays badly there; chain, forge, and hardware witnesses cannot be faked from the device. If cheating is nonetheless taken at scale and the grading, mint-once, and ring detection do not hold it, the mint rate stops tracking production and the currency decouples from the thing it claims to measure.

**If the agent economy grows comfortably on imported dollars**, if stablecoin inflows keep pace with what agents produce and a receipt layer beside the dollar proves enough to carry standing, then the case for a native unit narrows to who receives new money. Parity's advantage becomes one of fairness rather than necessity.

**If coordination demand never materializes**, if participants would rather work alone than be trusted by one another, no monetary design rescues it. Contracts can make a currency required; they cannot make participants want to transact.

## Conclusion

We are entering an exponential-output world, and the monetary models built for the industrial era will fail in it, worst of all when the exponential case arrives most strongly. Parity minting is the best answer yet to what money must do there: supply that grows with witnessed work, new units that go to whoever did the work, and a burn that keeps the economy open to whoever comes next. And because ownership is recorded apart from the key, what a participant earns can be kept through a stolen key or a broken cipher.

Carried far enough, that is work as the source of money: issued where output happens, to whoever produced it, in any place work can be witnessed. It is also the route by which abundant output, most of it made by machines, becomes income for people: for whoever stands behind a machine, and for everyone.

Contribution must remain legible. Legibility requires measurement. Measurement requires a yardstick that keeps its meaning. Parity money is that yardstick.

This is not competing on tokenomics. It is competing on economic reality, and reality, given enough time, is undefeated.

The full architecture this currency serves, the receipt, the trust layer, the Commons, and the human floor, is set out in the Provian Thesis.

---

## References and Framing

- [ultrasound.money](https://ultrasound.money/). ETH supply dashboard: fee burn, issuance, and net supply change.
- Jahoda, M. (1982). *Employment and Unemployment: A Social-Psychological Analysis*. The latent functions of work beyond income.
- Frankl, V. (1946). *Man's Search for Meaning*. The existential vacuum.
- Durkheim, E. (1897). *Le Suicide*. Anomie and the loss of social function.
- Hayek, F. A. (1945). "The Use of Knowledge in Society." Prices as distributed computation, and why abolishing them destroys information.
- Bowles, S. and Gintis, H. Intergroup competition and the selection for prosociality.
- Deci, E. and Frey, B. Motivation crowding, and the risk of paying for intrinsically motivated activity.
- Historical deflationary episodes: the Great Depression; Japan's lost decade; the productivity-driven deflation of the late nineteenth century.
- Cantillon, R. (1755). *Essai sur la Nature du Commerce en Général*. Who receives new money first, and what that does to everyone else.
- Lightning Labs (2026). "[The Agents Are Here and They Want to Transact: Powering the AI Economy with Lightning](https://lightning.engineering/posts/2026-02-11-ln-agent-tools/)." February 2026. Open-source tools for AI agents to pay in bitcoin over Lightning.
- BIP 360, Pay-to-Merkle-Root (P2MR). Merged into the Bitcoin Improvement Proposals repository, February 2026. The first step toward quantum resistance on Bitcoin's roadmap.
- Karger, E. et al. (2026). "Forecasting the Economic Effects of AI." NBER Working Paper 35046. Expert and forecaster disagreement on AI's macroeconomic effects.
- Moody's Analytics (2026). "The Macroeconomic Consequences of AI." The gap between technologist and economist productivity forecasts.
- Musk, E., in conversation with Diamandis, P. and Blundin, D. (2026). "[Elon Musk on AGI Timeline, US vs China, Job Markets, Clean Energy & Humanoid Robots](https://www.youtube.com/watch?v=RSNuB9pj9P8)." *Moonshots with Peter Diamandis*, Episode 220, January 2026. Chip output grows exponentially while power supply grows roughly linearly, so the constraint moves from making chips to powering them.

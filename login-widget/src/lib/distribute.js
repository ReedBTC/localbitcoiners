/**
 * Compute weight-proportional msats for each recipient.
 *
 * Splits in the Podcasting 2.0 spec are weights, not percentages. They
 * usually sum to 100 (the LB feed does), but the spec doesn't require
 * it. We sum the actual weights and apportion proportionally.
 *
 * Each leg's msats is floored to a whole sat (1000-msat boundary). Some
 * LNURL endpoints — Fountain in particular — reject sub-sat amounts
 * with "please specify a valid amount in millisats" even though the
 * amount is technically valid as msats. Whole-sat amounts are
 * universally accepted, so we round at the source.
 *
 * The rounding-loss remainder (also rounded to whole sats) is added to
 * the leg with the largest base share, so smallest-leg recipients
 * (often near LNURL minSendable) aren't squeezed below their floor.
 *
 * ⚠️ EVERY LEG WITH A WEIGHT GETS AT LEAST ONE SAT, taken from the largest
 * leg, when the total allows it (2026-12-09, for song boosts: at 97% to the
 * song, the show's 33/33/34 rounds to 0 for Reed's leg below 102 sats, and a
 * boost that never reaches the node has no ledger row, no wall card and no bot
 * note). A leg of 0 sats would otherwise fail at the LNURL's minSendable. The
 * total is unchanged: the booster pays what they typed. Moved out of
 * payAllLegs.js so the rule can be tested in Node.
 */
export function distributeMsats(totalMsats, recipients, totalWeight) {
  const legs = recipients.map((r, i) => {
    const share = (totalMsats * r.splitWeight) / totalWeight
    return {
      recipient: r,
      index: i,
      msats: Math.floor(share / 1000) * 1000,
    }
  })
  const distributed = legs.reduce((acc, l) => acc + l.msats, 0)
  const remainder = Math.floor((totalMsats - distributed) / 1000) * 1000
  if (remainder > 0 && legs.length > 0) {
    let maxIdx = 0
    for (let i = 1; i < legs.length; i++) {
      if (legs[i].msats > legs[maxIdx].msats) maxIdx = i
    }
    legs[maxIdx].msats += remainder
  }
  const starved = legs.filter(l => l.msats < 1000 && l.recipient?.splitWeight > 0)
  for (const leg of starved) {
    let maxIdx = 0
    for (let i = 1; i < legs.length; i++) {
      if (legs[i].msats > legs[maxIdx].msats) maxIdx = i
    }
    const need = 1000 - leg.msats
    // Only from a leg that keeps a sat of its own afterwards.
    if (legs[maxIdx] === leg || legs[maxIdx].msats - need < 1000) break
    legs[maxIdx].msats -= need
    leg.msats += need
  }
  return legs
}

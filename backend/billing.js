const round2 = (n) => Math.round(n * 100) / 100;

/**
 * Works out a session bill at time `now`.
 *  - Hourly session:  hours used x hourly rate
 *  - Package session: package price + any overtime (beyond package minutes) at the hourly rate
 *  - Membership discount applies to the PC charge only; extras are not discounted.
 */
function computeBill(s, now, discountPercent = 0) {
  const minutes = Math.max(0, now - new Date(s.start_time)) / 60000;
  let overtime = 0;
  let pc;
  if (s.package_minutes) {
    overtime = Math.max(0, minutes - s.package_minutes);
    pc = s.package_price + (overtime / 60) * s.hourly_rate;
  } else {
    pc = (minutes / 60) * s.hourly_rate;
  }
  pc = round2(pc);
  const discount = round2((pc * discountPercent) / 100);
  return {
    minutes: round2(minutes),
    overtime_minutes: round2(overtime),
    pc_charge: pc,
    discount_percent: discountPercent,
    discount_amount: discount,
    extra_charge: s.extra_charge,
    total: round2(pc - discount + s.extra_charge),
  };
}

module.exports = { round2, computeBill };

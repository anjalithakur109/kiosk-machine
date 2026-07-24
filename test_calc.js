function myCalc(dailyRate) {
  let principal = 10;
  let interest = 0;
  let penalty = 0;
  
  // 1 day (01-02 jul)
  interest += principal * dailyRate;
  
  // 2 jul payment 4
  principal -= 4; // ignoring interest deduction for a sec
  
  // 4 days (02-06 jul)
  interest += principal * dailyRate * 4;
  
  // 6 jul payment 4
  principal -= 4; 
  
  // 9 days (06-15 jul)
  interest += principal * dailyRate * 9;
  
  return interest;
}
console.log(myCalc(0.01));
console.log(myCalc(1 / 140));

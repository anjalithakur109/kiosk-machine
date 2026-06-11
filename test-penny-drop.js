async function testPennyDrop() {
  const url = 'https://api.signzy.app/api/v3/bankaccountverification/pennydrop-v1';
  const token = 'bFcvp7k3w4NbvP1b7I0aE8DlpWaDr0GC';

  const payload = {
    beneficiaryAccount: "4458001500018048",
    beneficiaryIFSC: "PUNB0445800",
    beneficiaryMobile: "8986566181",
    beneficiaryName: "ravi",
    nameFuzzy: "true",
    nameMatchScore: "0.9"
  };

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': token
      },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    console.log("Status:", res.status);
    console.log("Response:", JSON.stringify(data, null, 2));
  } catch (err) {
    console.error(err);
  }
}

testPennyDrop();

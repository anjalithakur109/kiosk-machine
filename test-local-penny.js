async function testLocalPennyDrop() {
  const url = 'http://localhost:5001/api/penny-drop';

  const payload = {
    beneficiaryAccount: "4458001500018048",
    beneficiaryIFSC: "PUNB0445800",
    beneficiaryMobile: "8986566181",
    beneficiaryName: "ravi",
    panNumber: "ABCDE1234F"
  };

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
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

testLocalPennyDrop();

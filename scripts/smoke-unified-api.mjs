const url = "http://localhost:4000/graphql";

async function gql(query, variables) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  return res.json();
}

const ats = await gql(
  "query($tin:String!){ atsOpenVacancies(tin:$tin){ id title } }",
  { tin: "0000000000" },
);
console.log(
  "atsOpenVacancies",
  ats.errors ? ats.errors[0].message : `count=${(ats.data.atsOpenVacancies || []).length}`,
);

const waiterTables = await gql("{ waiterTables { id } }");
console.log(
  "waiterTables unauth",
  waiterTables.errors ? waiterTables.errors[0].message : "unexpected success",
);

const menu = await gql("{ menuItems { id } }");
console.log(
  "menuItems unauth",
  menu.errors ? menu.errors[0].message : "unexpected success",
);

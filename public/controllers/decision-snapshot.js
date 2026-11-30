export function snapshotDecisions(snapshot) {
  const decisions=snapshot?.decisionSnapshot;
  return decisions ? {decisions,failed:false} : {decisions:{items:[],counts:{total:0,here:0,notify:0,byKind:{}},errors:[]},failed:true};
}

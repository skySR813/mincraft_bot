// 「!」の言い回しが、どの指示として解釈されるか。agent.js から解釈の関数だけを取り出して調べる（サーバーは不要）
const fs=require('fs'), vm=require('vm'), path=require('path');
const src=fs.readFileSync(path.join(__dirname,'..','linux-agent','agent.js'),'utf8');
const at=src.indexOf('\nfunction parseChatIntent('); if(at<0) throw new Error('parseChatIntent not found');
const ctx={bot:{username:'HelperBot'},pendingChatConfirm:new Map(),Date,Number,String,RegExp,Math};
vm.createContext(ctx); vm.runInContext(src.slice(at,src.indexOf('\n}',at)+2),ctx);

const expected=[
  ['!こっちきて','come'],['!こっちに来てください','come'],['!戻ってきて','come'],
  ['!水流エレベーターでこっちきて','come_elevator','water'],['!はしごでこっちに来て','come_elevator','ladder'],
  ['!水流エレベーターで上がって','vertical_recovery','water'],['!はしごで上がって','vertical_recovery','ladder'],['!上がってきて','vertical_recovery','water'],
  ['!階段を掘って','dig_stairs'],['!地上まで階段をつなげて','dig_stairs'],
  ['!掘削を続けて','dig_continue'],['!掘削を止めて','dig_stop'],['!進捗','dig_status'],
  ['!ついてきて','follow'],['!止まって','stop'],['!x=-190 y=66 z=240へ行って','goto'],['!goto 1 2 3','goto'],
  ['!足場は置かないで','no_scaffold'],['!チェストに入れなくていい','no_chest'],
  ['こっちきて',null],['階段を掘って',null] // 「!」なしは雑談
];
let failed=0;
for(const [text,intent,by] of expected){
  const r=ctx.parseChatIntent(text,'Friend'), ok=r.intent===intent&&(!by||r.args.by===by);
  if(!ok){ failed++; console.log('NG',text,'->',r.intent,r.args?.by||'','（期待: '+intent+(by?' '+by:'')+'）'); }
}
console.log(failed?failed+' 件が期待と違います':expected.length+' 件すべて期待どおり');
process.exit(failed?1:0);

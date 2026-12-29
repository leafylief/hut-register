window.RUN=async(occ)=>{const A=await LAB.device('ipad','1180x820',{scale:.6}),B=await LAB.device('phone','390x655',{scale:.6,pin:'2222'});say('A',A.text('.tabs'),'| B',B.text('.tabs'));say(A.toast(),B.toast());
 LAB.check('both signed in',!!A.q('.tabs button')&&!!B.q('.tabs button'));await LAB.set(LAB.env,'square_token','EAAAlab');
 for(let i=0;i<12;i++)await LAB.api('door/guestadd',{occurrence_id:occ,name:RQ_NAMES.big[i],grp:'guests',plus:i%2});
 LAB.square.sell([LAB.square.li(LAB.square.item.door,2)],{tip:200});LAB.square.sell([LAB.square.li(LAB.square.item.door)],{cash:1});
 await A.tab('list');await B.tab('list');await wait(2500);say('A',A.text('.stat'),'B',B.text('.stat'));await A.tab('money');await wait(1500);say(A.text('.tsales'));say(A.toast())};

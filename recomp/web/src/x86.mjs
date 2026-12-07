import {bindImports, hex} from './pe.js';

const alignPage = value => Math.ceil(value / 4096) * 4096;
export const PROCESS_LAYOUT = Object.freeze({
  stackBase:0x0f000000, stackSize:0x100000,
  gateways:0x60000000, gdt:0x70000000, teb:0x7ffde000, peb:0x7ffdf000,
});

function uint32(value) {
  const bytes=new Uint8Array(4); new DataView(bytes.buffer).setUint32(0,value,true); return bytes;
}

// Segment descriptor for Windows' FS selector. Unicorn's 32-bit x86 uses the GDT,
// rather than the 64-bit FS_BASE MSR, to resolve FS-relative instructions.
function dataDescriptor(base,limit,access=0xf3,flags=0x40) {
  const bytes=new Uint8Array(8), view=new DataView(bytes.buffer);
  view.setUint16(0,limit & 0xffff,true); view.setUint16(2,base & 0xffff,true);
  bytes[4]=(base>>>16)&0xff; bytes[5]=access;
  bytes[6]=flags|((limit>>>16)&0xf); bytes[7]=base>>>24;
  return bytes;
}

export function createX86Runtime(uc,image) {
  const cpu=new uc.Unicorn(uc.ARCH_X86,uc.MODE_32), {pe}=image;
  const layout=PROCESS_LAYOUT, hooks=[], gateways=new Map();
  let closed=false, used=false;
  const write32=(address,value)=>cpu.mem_write(address,uint32(value));
  const read32=address=>new DataView(cpu.mem_read(address,4).buffer).getUint32(0,true);
  const register=name=>cpu.reg_read_i32(uc['X86_REG_'+name])>>>0;
  const snapshot=()=>Object.fromEntries(['EIP','ESP','EBP','EAX','EBX','ECX','EDX','ESI','EDI','EFLAGS'].map(name=>[name,hex(register(name))]));
  const close=()=>{
    if (closed) return;
    closed=true;
    for (const hook of hooks) cpu.hook_del(hook);
    cpu.close();
  };
  try {
    // Gateways stop BEFORE an imported API runs. They are `int 0x2e`: run() catches it with an
    // interrupt hook (a code hook of any range crashes Unicorn.js 2.1.4 on long blocks).
    // They are not fake implementations returning success to the original game.
    let nextGate=layout.gateways;
    bindImports(image,(dll,symbol)=>{
      const address=nextGate; nextGate+=16;
      gateways.set(address,{dll,name:symbol.name,ordinal:symbol.ordinal,iatVA:hex(symbol.iatVA)});
      return address;
    });
    const callbackGate=nextGate; nextGate+=16; // guest code called by the host returns here
    const threadExitGate=nextGate; nextGate+=16; // a guest thread's start routine returns here
    const dynamicGates=new Map(); let dynamicNext=nextGate; nextGate+=16*4096; const dynamicEnd=nextGate; // GetProcAddress targets
    const gateSize=alignPage(nextGate-layout.gateways);
    cpu.mem_map(layout.gateways,gateSize,uc.PROT_ALL);
    const gateBytes=new Uint8Array(gateSize);
    for (let i=0;i<gateBytes.length;i+=2) {gateBytes[i]=0xcd;gateBytes[i+1]=0x2e;}
    cpu.mem_write(layout.gateways,gateBytes);
    cpu.mem_protect(layout.gateways,gateSize,uc.PROT_READ|uc.PROT_EXEC);

    cpu.mem_map(pe.imageBase,alignPage(pe.imageSize),uc.PROT_ALL);
    const mapped=new Uint8Array(image.memory.buffer);
    cpu.mem_write(pe.imageBase,mapped.subarray(pe.imageBase,pe.imageBase+pe.headerSize));
    for (const section of pe.sections) cpu.mem_write(section.va,mapped.subarray(section.va,section.va+section.rawSize));
    cpu.mem_protect(pe.imageBase,alignPage(pe.imageSize),uc.PROT_NONE);
    cpu.mem_protect(pe.imageBase,alignPage(pe.headerSize),uc.PROT_READ);
    for (const s of pe.sections) cpu.mem_protect(s.va,alignPage(s.extent),
      (s.readable?uc.PROT_READ:0)|(s.writable?uc.PROT_WRITE:0)|(s.executable?uc.PROT_EXEC:0));

    cpu.mem_map(layout.stackBase,layout.stackSize,uc.PROT_READ|uc.PROT_WRITE);
    cpu.mem_map(layout.teb,4096,uc.PROT_READ|uc.PROT_WRITE);
    cpu.mem_map(layout.peb,4096,uc.PROT_READ|uc.PROT_WRITE);
    cpu.mem_map(layout.gdt,4096,uc.PROT_READ|uc.PROT_WRITE);
    const stackTop=layout.stackBase+layout.stackSize;
    write32(layout.teb,0xffffffff); // NT_TIB.ExceptionList
    write32(layout.teb+4,stackTop); write32(layout.teb+8,layout.stackBase);
    write32(layout.teb+0x18,layout.teb); write32(layout.teb+0x30,layout.peb);
    write32(layout.peb+8,pe.imageBase);
    cpu.mem_write(layout.gdt+1*8,dataDescriptor(0,0xfffff,0x9b,0xc0));
    cpu.mem_write(layout.gdt+2*8,dataDescriptor(0,0xfffff,0x93,0xc0));
    cpu.mem_write(layout.gdt+7*8,dataDescriptor(layout.teb,4095));
    const gdtr=uc._malloc(24);
    try {
      for (let i=0;i<24;i++) uc.setValue(gdtr+i,0,'i8');
      uc.setValue(gdtr+8,BigInt(layout.gdt),'i64'); uc.setValue(gdtr+16,63,'i32');
      const error=uc.ccall('uc_reg_write','number',['pointer','number','pointer'],[
        uc.getValue(cpu.handle_ptr,'*'),uc.X86_REG_GDTR,gdtr,
      ]);
      if (error!==uc.ERR_OK) throw new Error(`Cannot set GDTR: ${uc.strerror(error)}`);
    } finally {uc._free(gdtr);}
    cpu.reg_write_i32(uc.X86_REG_CS,0x08);
    for (const name of ['DS','ES','SS']) cpu.reg_write_i32(uc['X86_REG_'+name],0x10);
    cpu.reg_write_i32(uc.X86_REG_FS,0x3b);
    cpu.reg_write_i32(uc.X86_REG_ESP,stackTop-16);
    cpu.reg_write_i32(uc.X86_REG_EBP,0);
    cpu.reg_write_i32(uc.X86_REG_EFLAGS,0x202);
    cpu.reg_write_i32(uc.X86_REG_EIP,pe.entryVA);

    function traceUntilImport({instructionBudget=10000,traceLimit=256}={}) {
      if (used) throw new Error('Startup trace is single-use; create a new runtime to repeat it');
      if (!Number.isInteger(instructionBudget)||instructionBudget<1||instructionBudget>1000000) throw new Error('Invalid instruction budget');
      if (!Number.isInteger(traceLimit)||traceLimit<1||traceLimit>10000) throw new Error('Invalid trace limit');
      used=true;
      let instructions=0, stop=null, emulationError=null;
      const trace=[];
      hooks.push(cpu.hook_add(uc.HOOK_CODE,(_cpu,guestAddress,size)=>{
        const address=Number(guestAddress), imported=gateways.get(address);
        if (imported) {
          const esp=register('ESP');
          stop={kind:'win32-import',address:hex(address),api:imported,
            returnVA:hex(read32(esp)),stackArguments:Array.from({length:4},(_,i)=>hex(read32(esp+4+i*4)))};
          cpu.emu_stop(); return;
        }
        instructions++;
        const record={address:hex(address),bytes:[...cpu.mem_read(address,size)].map(b=>b.toString(16).padStart(2,'0')).join(''),registers:snapshot()};
        if (trace.length===traceLimit) trace.shift();
        trace.push(record);
      }));
      hooks.push(cpu.hook_add(uc.HOOK_MEM_INVALID,(_cpu,type,address,size,value)=>{
        stop={kind:'memory-fault',type,address:hex(Number(address)),size,value:String(value)};
        return false;
      }));
      try {cpu.emu_start(pe.entryVA,0,0,instructionBudget);} catch (error) {emulationError=String(error);}
      return {state:stop?.kind==='win32-import'?'blocked-on-win32-api':stop?.kind==='cpu-exception'?'cpu-exception':stop?'memory-fault':emulationError?'cpu-error':'instruction-budget-exhausted',
        engine:'Unicorn.js 2.1.4 / x86 / WebAssembly',entryVA:hex(pe.entryVA),x86Executed:instructions>0,
        instructionsObserved:instructions,instructionBudget,traceTruncated:instructions>trace.length,
        stop,registers:snapshot(),exceptionList:hex(read32(layout.teb)),trace,emulationError,
        environment:{stackBase:hex(layout.stackBase),stackSize:layout.stackSize,teb:hex(layout.teb),peb:hex(layout.peb),fsSelector:'0x3b',
          apiCallsExecuted:0,dllsExecuted:0,syntheticProcessEnvironment:true,privilegeLevel:0},
        gameStarted:false};
    }
    const mem={
      read32,write32,
      readBytes:(address,size)=>cpu.mem_read(address,size),
      writeBytes:(address,bytes)=>cpu.mem_write(address,bytes),
      map:(address,size)=>cpu.mem_map(address,size,uc.PROT_READ|uc.PROT_WRITE),
      mapCode:(address,size)=>cpu.mem_map(address,size,uc.PROT_ALL),
      readCString(address,limit=4096) {
        const out=[];
        for (let i=0;i<limit;i++) {const b=cpu.mem_read(address+i,1)[0]; if (!b) break; out.push(b);}
        return String.fromCharCode(...out);
      },
    };

    // Runs the original code and dispatches imports to the Win32 layer. stdcall: the
    // callee pops its arguments, so ESP += 4 + 4*argc and EIP = return address.
    // An import without a handler stops the run (never a fake success).
    function run(win32,{instructionBudget=5000000,trapFlag=true,tailTrace=0,breakOn=[],logArgs=[],apiLogLimit=200,tailResetOn=[],breakAt=[],schedule=[],armBreakOn=null,logAllAfter=null,logAllLimit=3000,coverage=null}={}) {
      // coverage: {base, bits:Uint8Array} marks every guest EIP seen while single-stepping (static recompiler input).
      if (used) throw new Error('Runtime is single-use; create a new runtime to repeat it');
      used=true;
      let instructions=0, stop=null, emulationError=null, resume=false, traps=0;
      // Single-step (EFLAGS.TF) makes every translation block one instruction long. It is
      // the only way found to stop Unicorn.js 2.1.4 crashing on long blocks (see the root README).
      const singleStep=!!trapFlag;
      if (singleStep) cpu.reg_write_i32(uc.X86_REG_EFLAGS,register('EFLAGS')|0x100);
      const recent=[], apiLog=[], argLog=[];
      const argAt=index=>read32(register('ESP')+4+index*4);
      // Only gateway addresses are instrumented; per-instruction hooks enlarge TCG blocks
      // enough to crash Unicorn.js on long straight-line game code.
      let frames=[]; let breakArmed=!armBreakOn; let logAllOn=false; const tail=new Uint32Array(tailTrace||1); let tailPos=0;
      // ---- cooperative guest threads: contexts switch only inside API calls ----------------------------
      const REGS=['EAX','EBX','ECX','EDX','ESI','EDI','EBP','ESP','EIP','EFLAGS'];
      const mainThread={id:win32.state.threadId,handle:{kind:'thread',finished:false,exitCode:0,suspended:false},teb:layout.teb,ctx:null,frames,lastError:0,tls:win32.state.tls,blocked:false};
      const threads=[mainThread]; let current=mainThread, blockedStreak=0, nextThreadId=win32.state.threadId+4, nextTeb=0x7ffdc000, nextStack=0x0e000000;
      const saveContext=t=>{t.ctx=Object.fromEntries(REGS.map(n=>[n,cpu.reg_read_i32(uc['X86_REG_'+n])])); t.frames=frames; t.lastError=win32.state.lastError; t.tls=win32.state.tls;};
      const loadContext=t=>{
        for (const n of REGS) cpu.reg_write_i32(uc['X86_REG_'+n],t.ctx[n]);
        frames=t.frames; win32.state.lastError=t.lastError; win32.state.tls=t.tls; win32.state.threadId=t.id;
        cpu.mem_write(layout.gdt+7*8,dataDescriptor(t.teb,4095)); cpu.reg_write_i32(uc.X86_REG_FS,0x3b);
      };
      const runnable=t=>!t.handle.finished&&!t.handle.suspended;
      const nextThread=()=>{
        const i=threads.indexOf(current);
        for (let k=1;k<=threads.length;k++) {const t=threads[(i+k)%threads.length]; if (runnable(t)) return t;}
        return null;
      };
      const switchTo=t=>{if (t===current) return; saveContext(current); current=t; loadContext(t);};
      const sched={
        create(start,param,suspended,stackSize) {
          const size=Math.max(stackSize||0x100000,0x10000), stackBase=nextStack-size; nextStack=stackBase;
          cpu.mem_map(stackBase,size,uc.PROT_READ|uc.PROT_WRITE);
          const teb=nextTeb; nextTeb-=0x2000; cpu.mem_map(teb,4096,uc.PROT_READ|uc.PROT_WRITE);
          write32(teb,0xffffffff); write32(teb+4,stackBase+size); write32(teb+8,stackBase); write32(teb+0x18,teb); write32(teb+0x30,layout.peb);
          const sp=stackBase+size-16; write32(sp,threadExitGate); write32(sp+4,param);
          const t={id:nextThreadId,handle:{kind:'thread',finished:false,exitCode:0,suspended:!!suspended},teb,frames:[],lastError:0,tls:win32.state.tls.map(v=>(v===null?null:0)),
            ctx:{EAX:0,EBX:0,ECX:0,EDX:0,ESI:0,EDI:0,EBP:0,ESP:sp,EIP:start,EFLAGS:0x302}};
          nextThreadId+=4; threads.push(t); return t;
        },
        current:()=>current, threads,
      };
      const finish=(frame,value)=>{
        if (value&&typeof value==='object'&&value.jumpTo) { // continue into a real guest function as if called directly
          cpu.reg_write_i32(uc.X86_REG_ESP,frame.esp|0); cpu.reg_write_i32(uc.X86_REG_EIP,value.jumpTo|0); return value.jumpTo>>>0;
        }
        const eax=(typeof value==='object'&&value?value.eax:value??0)>>>0;
        cpu.reg_write_i32(uc.X86_REG_EAX,eax|0);
        if (typeof value==='object'&&value&&value.edx!==undefined) cpu.reg_write_i32(uc.X86_REG_EDX,value.edx|0);
        cpu.reg_write_i32(uc.X86_REG_ESP,(frame.esp+(frame.cdecl?4:4+frame.argc*4))|0);
        cpu.reg_write_i32(uc.X86_REG_EIP,frame.returnVA|0);
        return eax;
      };
      // Starts a guest stdcall function on behalf of a host handler; it returns to callbackGate.
      const startGuestCall=(frame,{fn,args})=>{
        let sp=frame.esp-16;
        for (let i=args.length-1;i>=0;i--) {sp-=4; write32(sp,args[i]>>>0);}
        sp-=4; write32(sp,callbackGate);
        cpu.reg_write_i32(uc.X86_REG_ESP,sp|0); cpu.reg_write_i32(uc.X86_REG_EIP,fn|0);
      };
      const advance=(frame,input)=>{
        const step=frame.gen.next(input);
        if (step.done) {frames.pop(); return finish(frame,step.value);}
        startGuestCall(frame,step.value.guestCall); return null;
      };
      hooks.push(cpu.hook_add(uc.HOOK_INTR,(_cpu,intno)=>{
        if (intno===1&&singleStep) {traps++; if (coverage) {const e=register('EIP')-coverage.base; if (e>=0&&e<coverage.bits.length) coverage.bits[e]=1;} if (breakArmed&&breakAt.length&&breakAt.includes(register('EIP'))) {stop={kind:'debug-break',at:hex(register('EIP'))}; cpu.emu_stop(); return;} if (tailTrace) {tail[tailPos++%tailTrace]=register('EIP');} return;}
        const address=register('EIP')-2;
        if (intno===0x2e&&address===threadExitGate) {
          current.handle.finished=true; current.handle.exitCode=register('EAX'); blockedStreak=0;
          const next=nextThread();
          if (!next) {stop={kind:'deadlock',detail:'last runnable thread finished'}; cpu.emu_stop(); return;}
          switchTo(next); resume=true; cpu.emu_stop(); return;
        }
        if (intno===0x2e&&address===callbackGate) {
          const frame=frames[frames.length-1];
          try {advance(frame,register('EAX'));} catch (error) {stop={kind:'host-error',message:String(error?.stack??error)}; cpu.emu_stop(); return;}
          if (stop) {cpu.emu_stop(); return;}
          resume=true; cpu.emu_stop(); return;
        }
        const imported=intno===0x2e?gateways.get(address):undefined;
        if (!imported) {stop={kind:'cpu-exception',intno,eip:hex(register('EIP'))}; cpu.emu_stop(); return;}
        const esp=register('ESP'), entry=win32.lookup(imported.dll,imported.name,imported);
        if (!entry) {
          stop={kind:'win32-import',address:hex(address),api:imported,returnVA:hex(read32(esp)),
            stackArguments:Array.from({length:6},(_,i)=>hex(read32(esp+4+i*4)))};
          cpu.emu_stop(); return;
        }
        const returnVA=read32(esp), key=`${imported.dll}!${imported.name}`;
        if (tailResetOn.includes(key)) tailPos=0;
        if (armBreakOn===key) breakArmed=true;
        if (logAllAfter===key) logAllOn=true;
        if (logArgs.includes(key)||(logAllOn&&argLog.length<logAllLimit&&!/Critical|TlsGetValue|LastError/.test(key))) argLog.push(`${key}(${Array.from({length:Math.max(entry.argc,1)},(_,i)=>hex(read32(esp+4+i*4))).join(', ')}) @${hex(returnVA)}`);
        if (breakOn.includes(key)||breakOn.includes(`${key}@${hex(returnVA)}`)) {stop={kind:'debug-break',api:imported,returnVA:hex(returnVA),stackArguments:Array.from({length:6},(_,i)=>hex(read32(esp+4+i*4)))}; cpu.emu_stop(); return;}
        const ctl={gateway:(dll,name)=>{
          const id=`${dll.toLowerCase()}!${name}`; if (dynamicGates.has(id)) return dynamicGates.get(id);
          if (dynamicNext>=dynamicEnd) throw new Error('dynamic gateway pool exhausted');
          const a=dynamicNext; dynamicNext+=16; dynamicGates.set(id,a); gateways.set(a,{dll,name,ordinal:null,iatVA:'dynamic'}); return a;
        },sched,returnVA,esp,exit:code=>{stop={kind:'exit',code,api:imported};},
          unsupported:detail=>{stop={kind:'unsupported-api-variant',api:imported,detail,returnVA:hex(returnVA)};}};
        const frame={esp,returnVA,argc:entry.argc,cdecl:!!entry.cdecl,gen:null};
        let result, eax=null;
        try {
          // Arguments are read relative to the ESP at entry: generator handlers resume after guest calls
          // that moved ESP, and must still see their own arguments.
          result=entry.fn(i=>read32(esp+4+i*4),ctl);
          if (result&&result.block) {
            // Cannot proceed on this thread: retry this very API call when it is scheduled again.
            blockedStreak++;
            const others=threads.filter(t=>t!==current&&runnable(t));
            if (!others.length||blockedStreak>threads.length*4+4) {
              if (result.timeoutValue!==undefined) {blockedStreak=0; result=result.timeoutValue;}
              else {stop={kind:'deadlock',api:imported,detail:result.reason??'all threads blocked'}; cpu.emu_stop(); return;}
            } else {
              cpu.reg_write_i32(uc.X86_REG_EIP,address|0); switchTo(nextThread()); resume=true; cpu.emu_stop(); return;
            }
          } else blockedStreak=0;
          if (result&&typeof result==='object'&&result.yield) {const y=result; result=y.eax; const next=nextThread(); eax=finish(frame,result); if (next&&next!==current) switchTo(next); resume=true; cpu.emu_stop(); return;}
          if (result&&typeof result.next==='function') {frame.gen=result; frames.push(frame); eax=advance(frame,undefined);}
          else eax=finish(frame,result);
        } catch (error) {stop={kind:'host-error',api:imported,returnVA:hex(returnVA),args:Array.from({length:4},(_,i)=>{try{return hex(argAt(i));}catch{return '?';}}),thread:current.id,message:String(error?.stack??error).split(String.fromCharCode(10)).slice(0,3).join(' | ')};}
        win32.state.calls.set(key,(win32.state.calls.get(key)??0)+1);
        if (apiLog.length>=(apiLogLimit)) apiLog.shift(); apiLog.push(`${key} -> ${eax===null?"(guest call)":hex(eax)} @${hex(returnVA)}`);
        if (stop) {cpu.emu_stop(); return;}
        resume=true; cpu.emu_stop();
      }));
      // Blocks, not instructions, are counted: it is the cheapest budget Unicorn offers.
      // Host events (e.g. scripted input) fire at block counts; they only change host-side state.
      const pending=[...schedule].sort((a,b)=>a.atBlock-b.atBlock);
      hooks.push(cpu.hook_add(uc.HOOK_BLOCK,()=>{
        if (++instructions>=limit) cpu.emu_stop();
        while (pending.length&&instructions>=pending[0].atBlock) pending.shift().run(win32);
      }));
      hooks.push(cpu.hook_add(uc.HOOK_MEM_INVALID,(_cpu,type,address,size,value)=>{
        stop={kind:'memory-fault',type,address:hex(Number(address)),size,value:String(value),eip:hex(register('EIP'))};
        return false;
      }));
      // The block budget is the only bound: each API call restarts emu_start, and loading a game
      // makes tens of millions of API calls (a former 10 M restart cap stopped the run mid-load).
      let limit=instructionBudget;
      const step=budget=>{
        limit=budget;
        if (!stop&&!emulationError) do {
          resume=false;
          try {cpu.emu_start(register('EIP'),0,0,0);}
          catch (error) {emulationError=String(error); if (process.env.SA_STACK) console.error(error.stack);}
        } while (resume&&!stop&&instructions<limit);
        return report();
      };
      // A paused run can be continued (long-lived sessions): report.continueFor(blocks).
      const report=()=>{
      const state=stop?.kind==='exit'?'process-exited':stop?.kind==='unsupported-api-variant'?'unsupported-api-variant':stop?.kind==='deadlock'?'deadlock':stop?.kind==='debug-break'?'debug-break':stop?.kind==='host-error'?'host-error':stop?.kind==='win32-import'?'blocked-on-win32-api':stop?'memory-fault':emulationError?'cpu-error'
        :instructions>=limit?'instruction-budget-exhausted':'stopped';
      return {state,continueFor:blocks=>step(instructions+blocks),
        clearStop:()=>{if (stop?.kind==='debug-break') {stop=null; return true;} return false;},
        setBreakAt:list=>{breakAt=list; breakArmed=true;},engine:'Unicorn.js 2.1.4 / x86 / WebAssembly',blocksExecuted:instructions,threads:threads.map(t=>({id:t.id,finished:t.handle.finished,suspended:t.handle.suspended})),singleStepTraps:traps,
        stop,emulationError,registers:snapshot(),
        tail:tailTrace?Array.from({length:Math.min(tailPos,tailTrace)},(_,i)=>hex(tail[(tailPos-Math.min(tailPos,tailTrace)+i)%tailTrace])):undefined,
        stackTop:(()=>{try{const e=register('ESP');return Array.from({length:12},(_,i)=>hex(read32(e+i*4)));}catch{return null;}})(),
        apiCallsExecuted:[...win32.state.calls.values()].reduce((a,b)=>a+b,0),
        apiCalls:Object.fromEntries(win32.state.calls),apiLog,argLog,gameStarted:false};
      };
      return step(instructionBudget);
    }
    return {cpu,mem,read32,snapshot,traceUntilImport,run,close};
  } catch (error) {close();throw error;}
}

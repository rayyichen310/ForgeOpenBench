import {expect,it,vi} from 'vitest';
import {groundMarkerPlacement,makeDrawCursors,makeDrawGroundMarkers,makeDrawTriggerLine} from './canvasOverlays';

it('hides saved cursor positions when the cursor switch is disabled',()=>{
  const ctx={save:vi.fn(),restore:vi.fn(),setLineDash:vi.fn(),beginPath:vi.fn(),moveTo:vi.fn(),lineTo:vi.fn(),stroke:vi.fn(),arc:vi.fn(),fill:vi.fn()};
  const deps={enabledRef:{current:false},cursorARef:{current:{x:1,y:1}},cursorBRef:{current:null}};
  const draw=makeDrawCursors(deps);
  const plot={ctx,bbox:{top:0,height:100},valToPos:()=>10};
  draw(plot as never);
  expect(ctx.moveTo).not.toHaveBeenCalled();
  deps.enabledRef.current=true;
  draw(plot as never);
  expect(ctx.moveTo).toHaveBeenCalledOnce();
});

it('draws the trigger level on the plot y scale after the view is zoomed',()=>{
  const ctx={save:vi.fn(),restore:vi.fn(),setLineDash:vi.fn(),beginPath:vi.fn(),moveTo:vi.fn(),lineTo:vi.fn(),stroke:vi.fn(),fillText:vi.fn()};
  // A y view of -0.5..4.5 V over 100 px, as after wheel zoom on a held capture.
  const valToPos=(v:number)=>100-(v+0.5)/5*100;
  makeDrawTriggerLine({getLevel:()=>1.8,viewMode:'time'})({ctx,bbox:{left:0,width:200},valToPos} as never);
  expect(ctx.moveTo).toHaveBeenCalledWith(0,54);
});

it('draws the trigger level on the trigger source channel scale',()=>{
  const ctx={save:vi.fn(),restore:vi.fn(),setLineDash:vi.fn(),beginPath:vi.fn(),moveTo:vi.fn(),lineTo:vi.fn(),stroke:vi.fn(),fillText:vi.fn()};
  const valToPos=vi.fn((_v:number,scale:string)=>scale==='y2'?30:70);
  makeDrawTriggerLine({getLevel:()=>1,viewMode:'time',getScale:()=>'y2'})({ctx,bbox:{left:0,width:200},valToPos} as never);
  expect(valToPos).toHaveBeenCalledWith(1,'y2',true);
  expect(ctx.moveTo).toHaveBeenCalledWith(0,30);
});

it('holds an off-screen ground marker at the edge it is beyond',()=>{
  expect(groundMarkerPlacement(50,0,100)).toEqual({y:50,off:null});
  expect(groundMarkerPlacement(-20,0,100)).toEqual({y:7,off:'above'});
  expect(groundMarkerPlacement(140,0,100)).toEqual({y:93,off:'below'});
  expect(groundMarkerPlacement(98,0,100)).toEqual({y:93,off:null});
});

it('marks each channel 0 V on its own scale and sets overlapping tags side by side',()=>{
  const ctx={save:vi.fn(),restore:vi.fn(),beginPath:vi.fn(),moveTo:vi.fn(),lineTo:vi.fn(),closePath:vi.fn(),fill:vi.fn(),fillText:vi.fn(),
    font:'',textAlign:'',textBaseline:'',fillStyle:''};
  const levels:Record<string,number>={y:60,y2:63};
  const valToPos=vi.fn((v:number,scale:string)=>v===0?levels[scale]:NaN);
  const draw=makeDrawGroundMarkers({viewMode:'time',getMarkers:()=>[
    {label:'1',color:'#F59E0B',scale:'y'},{label:'2',color:'#60A5FA',scale:'y2'}]});
  draw({ctx,bbox:{left:10,top:0,width:200,height:100},valToPos} as never);
  expect(ctx.fillText).toHaveBeenNthCalledWith(1,'1',expect.any(Number),60);
  expect(ctx.fillText).toHaveBeenNthCalledWith(2,'2',expect.any(Number),63);
  // CH2 is 3 px from CH1, so its tag starts one tag width (18 px + 2 px gap) further right.
  expect(ctx.moveTo).toHaveBeenNthCalledWith(1,10,53);
  expect(ctx.moveTo).toHaveBeenNthCalledWith(2,30,56);
  levels.y2=20;
  ctx.moveTo.mockClear();
  draw({ctx,bbox:{left:10,top:0,width:200,height:100},valToPos} as never);
  expect(ctx.moveTo).toHaveBeenNthCalledWith(2,10,13);
});

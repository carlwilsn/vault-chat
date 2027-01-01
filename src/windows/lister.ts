// What windows are open on this laptop, said by one hidden program (Windows PowerShell, there on every Windows): a line
// of JSON whenever it changes, looked at every 0.7 s. It runs only while something here wants it (./list.ts), reads
// names, sizes and icons, and never a picture. Sizes are real pixels, whatever the screen's scale.

/** One open window. */
export type OpenWindow = {
  /** Its handle and process: this very window, for as long as it is open. */
  id: string;
  /** The program's file name, without .exe ("RobloxStudioBeta"), and its own name for itself ("Roblox Studio"). */
  program: string;
  name: string;
  title: string;
  minimized: boolean;
  /** Its inside, w × h; `view`: the part the program draws its game, scene or video in, when it has one: x, y, w, h. */
  w: number;
  h: number;
  view: [number, number, number, number] | null;
};

// The view: the smallest visible child window that still takes 40% of the inside and leaves some of it out. Children
// that are a page, a text or a list by their class are not one, and a folder's window has none.
const CODE = String.raw`
using System;using System.Text;using System.Collections.Generic;using System.Diagnostics;using System.Runtime.InteropServices;
public static class VcWindows{
 public struct R{public int l,t,r,b;} public struct P{public int x,y;}
 delegate bool F(IntPtr h,IntPtr p);
 [DllImport("user32.dll")] static extern bool EnumWindows(F f,IntPtr p);
 [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h,F f,IntPtr p);
 [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h,out R r);
 [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h,out R r);
 [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h,ref P p);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h,StringBuilder s,int n);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,StringBuilder s,int n);
 [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);
 [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h,int i);
 [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
 [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h,int a,out int v,int n);
 static string Q(string s){var o=new StringBuilder();o.Append((char)34);foreach(char c in s){if(c<32||c>126||c==34||c==92)o.Append((char)92).Append('u').Append(((int)c).ToString("x4"));else o.Append(c);}return o.Append((char)34).ToString();}
 static Dictionary<uint,string[]> known=new Dictionary<uint,string[]>();
 static HashSet<string> drawn=new HashSet<string>();
 static string[] Prog(uint pid){string[] k;if(known.TryGetValue(pid,out k))return k;
  k=new[]{"","",""};try{using(var p=Process.GetProcessById((int)pid)){k[0]=p.ProcessName;k[1]=k[0];k[2]=p.MainModule.FileName;var d=p.MainModule.FileVersionInfo.FileDescription;if(!String.IsNullOrWhiteSpace(d))k[1]=d.Trim();}}catch{}
  return known[pid]=k;}
 static string Icon(string exe){try{using(var i=System.Drawing.Icon.ExtractAssociatedIcon(exe))using(var b=i.ToBitmap())using(var m=new System.IO.MemoryStream()){b.Save(m,System.Drawing.Imaging.ImageFormat.Png);return Convert.ToBase64String(m.ToArray());}}catch{return "";}}
 static string[] plain="Chrome_RenderWidget DirectUI DUIView UniversalDUI NamespaceTree ShellTab SHELLDLL Sys RichEdit RICHEDIT Edit Scintilla Mozilla Internet Windows.UI Microsoft.UI WebView CASCADIA _Ww EXCEL7".Split(' ');
 static bool Plain(string c){foreach(var p in plain)if(c.StartsWith(p,StringComparison.Ordinal))return true;return false;}
 static string View(IntPtr h,P o,int w,int ht){long best=(long)w*ht*97/100,min=(long)w*ht*40/100;string v="null";
  EnumChildWindows(h,(c,p)=>{R r;if(!IsWindowVisible(c)||!GetWindowRect(c,out r))return true;
   int l=Math.Max(r.l,o.x),t=Math.Max(r.t,o.y),x=Math.Min(r.r,o.x+w),y=Math.Min(r.b,o.y+ht);if(x<=l||y<=t)return true;
   long a=(long)(x-l)*(y-t);if(a<min||a>=best)return true;
   var s=new StringBuilder(128);GetClassName(c,s,128);if(Plain(s.ToString()))return true;
   best=a;v="["+(l-o.x)+","+(t-o.y)+","+(x-l)+","+(y-t)+"]";return true;},IntPtr.Zero);return v;}
 static string Look(uint app,List<string> icons){var o=new List<string>();
  EnumWindows((h,p)=>{if(!IsWindowVisible(h))return true;int ex=GetWindowLong(h,-20);if((ex&0x80)!=0&&(ex&0x40000)==0)return true;
   int cloak;if(DwmGetWindowAttribute(h,14,out cloak,4)==0&&cloak!=0)return true;
   var s=new StringBuilder(512);if(GetWindowText(h,s,512)==0)return true;
   uint pid;GetWindowThreadProcessId(h,out pid);if(pid==app)return true;
   var k=Prog(pid);if(k[0]==""||k[0]=="TextInputHost"||(k[0]=="explorer"&&s.ToString()=="Program Manager"))return true;
   bool min=IsIconic(h);R r;GetClientRect(h,out r);var z=new P();ClientToScreen(h,ref z);
   if(!min&&(r.r<40||r.b<40))return true;
   if(drawn.Add(k[0]))icons.Add(Q(k[0])+":"+Q(k[2]==""?"":Icon(k[2])));
   o.Add("{'id':'"+h.ToInt64()+"."+pid+"','program':"+Q(k[0])+",'name':"+Q(k[1])+",'title':"+Q(s.ToString().Replace((char)39,(char)0x2019))+",'minimized':"+(min?"true":"false")+",'w':"+r.r+",'h':"+r.b+",'view':"+(min||k[0]=="explorer"?"null":View(h,z,r.r,r.b))+"}");return true;},IntPtr.Zero);
  return String.Join(",",o);}
 public static void Run(uint app,bool once){SetThreadDpiAwarenessContext(new IntPtr(-4));string was=null;var w=Console.Out;
  for(;;){var icons=new List<string>();var now=Look(app,icons);
   if(now!=was){was=now;w.WriteLine(("{'windows':["+now+"],'icons':{"+String.Join(",",icons)+"}}").Replace((char)39,(char)34));w.Flush();}
   if(once)return;System.Threading.Thread.Sleep(700);}}
}`;

/** The program and its arguments. Vault-chat's own windows are left out: they are the program's that starts this one. */
export function listerCommand(once = false): { program: string; args: string[] } {
  const script = [
    "$ErrorActionPreference='Stop'",
    `$app=(Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId`,
    "Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'",
    CODE.trim(),
    "'@",
    `[VcWindows]::Run($app,$${once})`,
  ].join("\n");
  return { program: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", script] };
}

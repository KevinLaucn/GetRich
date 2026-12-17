// Unicode NSIS plug-in. The page paints its own background underneath real
// native controls. No overlapping static bitmap, WebView or second window.
#define UNICODE
#define _UNICODE
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <commctrl.h>
#include <algorithm>
#include <string>
#include <cstdlib>
#include "brand-colors.h"

namespace {
struct Stack { Stack* next; wchar_t value[1]; };
std::wstring pop(Stack** stack) {
    if (!*stack) return {};
    auto item = *stack;
    *stack = item->next;
    std::wstring value(item->value);
    GlobalFree(item);
    return value;
}
HWND handle(Stack** stack) {
    return reinterpret_cast<HWND>(wcstoul(pop(stack).c_str(), nullptr, 10));
}

enum { Setup, Install, Update, Finish };
enum { Minimize = 7401, Close, Toggle, Primary };
constexpr int width = 500, height = 480;
struct Page {
    HWND frame{}, page{}, paths[2]{}, browse[2]{}, errors[2]{};
    // Each native edit and its folder button share one tinted, rounded surface.
    static constexpr int fieldLeft = 116, fieldWidth = 268, fieldHeight = 30;
    static constexpr int fieldTop(int i) { return 238 + i * 69; }
    HBRUSH fields[2]{};
    COLORREF fill[2]{};
    int mode{};
    bool expanded{};
    std::wstring version, arch, stage = L"正在检查 WebView2 运行环境…";
    HBITMAP background{};
    HFONT body{}, small{}, heading{}, action{};
    int px(int x) const { return MulDiv(x, scale, 9600); }
    int scale = 9600;
    ~Page() {
        DeleteObject(background);
        for (auto brush : fields) DeleteObject(brush);
        for (auto font : {body, small, heading, action}) DeleteObject(font);
    }
    void fonts() {
        auto make = [&](int size, int weight) {
            return CreateFontW(-px(size),0,0,0,weight,FALSE,FALSE,FALSE,DEFAULT_CHARSET,
                OUT_DEFAULT_PRECIS,CLIP_DEFAULT_PRECIS,CLEARTYPE_QUALITY,DEFAULT_PITCH,L"Microsoft YaHei UI");
        };
        body = make(13,400); small = make(12,400);
        heading = make(27,700); action = make(14,600);
    }
    void place(HWND control, int x, int y, int w, int h, bool visible = true) {
        SetWindowPos(control, nullptr, px(x), px(y), px(w), px(h),
            SWP_NOZORDER | SWP_NOACTIVATE | (visible ? SWP_SHOWWINDOW : SWP_HIDEWINDOW));
    }
    void layout() {
        RECT client{};
        GetClientRect(frame, &client);
        SetWindowPos(page, HWND_TOP, 0, 0, client.right, client.bottom, SWP_NOACTIVATE);
        if (mode == Setup) {
            place(GetDlgItem(page,Toggle), 165, expanded ? 178 : 333, 170, 34);
            for (int i = 0; i < 2; ++i) {
                int y = fieldTop(i);
                place(paths[i], fieldLeft+9,y+6,fieldWidth-46,18,expanded);
                place(browse[i], fieldLeft+fieldWidth-34,y+2,30,26,expanded);
                ShowWindow(errors[i],SW_HIDE);
            }
        }
        if (mode == Install || mode == Update) {
            place(GetDlgItem(page,1004), 88,352,324,9);
            for (int id : {1006,1201,1202,1016,1027})
                SetWindowPos(GetDlgItem(page,id),nullptr,-500,-500,0,0,SWP_NOZORDER|SWP_HIDEWINDOW);
        }
        InvalidateRect(page,nullptr,TRUE);
    }
    void text(HDC dc, const wchar_t* value, HFONT font, COLORREF color, RECT r, UINT align = DT_CENTER) {
        auto old = SelectObject(dc,font);
        SetBkMode(dc,TRANSPARENT);
        SetTextColor(dc,color);
        DrawTextW(dc,value,-1,&r,align|DT_SINGLELINE|DT_VCENTER|DT_NOPREFIX|DT_END_ELLIPSIS);
        SelectObject(dc,old);
    }
    void draw(HDC dc, RECT client) {
        auto src = CreateCompatibleDC(dc);
        auto old = SelectObject(src, background);
        BITMAP bm{};
        GetObjectW(background,sizeof(bm),&bm);
        SetStretchBltMode(dc,HALFTONE);
        SetBrushOrgEx(dc,0,0,nullptr);
        StretchBlt(dc,0,0,client.right,client.bottom,src,0,0,bm.bmWidth,bm.bmHeight,SRCCOPY);
        SelectObject(src,old); DeleteDC(src);
        auto rect = [&](int x,int y,int w,int h) {
            return RECT{px(x),px(y),px(x+w),px(y+h)};
        };
        text(dc,mode == Update ? L"GetRich 更新程序" : L"GetRich 安装程序",small,Muted,rect(18,0,300,45),DT_LEFT);
        text(dc,arch.c_str(),small,Muted,rect(18,441,220,28),DT_LEFT);
        text(dc,version.c_str(),small,Muted,rect(245,441,237,28),DT_RIGHT);
        int y = expanded ? 113 : 202;
        text(dc,mode == Finish ? L"安装完成" : L"搞钱办",heading,Ink,rect(0,y,500,39));
        text(dc,L"全域运营平台",body,Muted,rect(0,y+41,500,23));
        if (expanded) {
            for (int i = 0; i < 2; ++i) {
                const int row = fieldTop(i);
                text(dc,i ? L"数据存储目录" : L"安装目录",small,Ink,
                     rect(fieldLeft+2,row-22,fieldWidth,19),DT_LEFT);
                wchar_t error[256]{};
                GetWindowTextW(errors[i],error,256);
                const bool focused = GetFocus() == paths[i] || GetFocus() == browse[i];
                const COLORREF edge = *error ? RGB(170,36,48) : focused ? Muted : RGB(255,255,255);
                auto pen = CreatePen(PS_SOLID,std::max(1,px(1)),edge);
                auto prevPen = SelectObject(dc,pen);
                auto prevBrush = SelectObject(dc,fields[i]);
                RoundRect(dc,px(fieldLeft),px(row),px(fieldLeft+fieldWidth),px(row+fieldHeight),
                          px(14),px(14));
                SelectObject(dc,prevPen); SelectObject(dc,prevBrush); DeleteObject(pen);
                text(dc,error,small,RGB(170,36,48),rect(70,row+30,360,17),DT_LEFT);
            }
        } else if (mode == Install || mode == Update) {
            text(dc,mode == Update ? L"正在更新搞钱办" : L"正在安装搞钱办",action,Ink,rect(0,305,500,34));
            text(dc,stage.c_str(),small,Muted,rect(25,369,450,26));
            if (mode == Update) text(dc,L"更新完成后将自动重启",small,Muted,rect(0,398,500,27));
        }
    }
    void button(DRAWITEMSTRUCT& b) {
        RECT r = b.rcItem;
        const bool primary = b.CtlID == Primary;
        const bool pressed = (b.itemState & ODS_SELECTED) != 0;
        // Restore the matching portion of the background for the rounded corners.
        int saved = SaveDC(b.hDC);
        POINT origin{};
        MapWindowPoints(b.hwndItem,page,&origin,1);
        SetViewportOrgEx(b.hDC,-origin.x,-origin.y,nullptr);
        RECT client{}; GetClientRect(page,&client);
        draw(b.hDC,client);
        RestoreDC(b.hDC,saved);
        if (b.hwndItem == browse[0] || b.hwndItem == browse[1]) {
            // Preserve the real button name for keyboard and screen-reader users.
            auto line = CreatePen(PS_SOLID,std::max(1,px(1)),pressed ? Hover : Muted);
            auto oldPen = SelectObject(b.hDC,line);
            auto oldBrush = SelectObject(b.hDC,GetStockObject(NULL_BRUSH));
            POINT folderIcon[] = {{px(8),px(18)}, {px(8),px(8)}, {px(13),px(8)},
                {px(15),px(10)}, {px(22),px(10)}, {px(22),px(18)}, {px(8),px(18)}};
            Polyline(b.hDC,folderIcon,7);
            MoveToEx(b.hDC,px(8),px(12),nullptr); LineTo(b.hDC,px(22),px(12));
            SelectObject(b.hDC,oldPen); SelectObject(b.hDC,oldBrush); DeleteObject(line);
            return;
        }
        if (primary) {
            auto brush = CreateSolidBrush(pressed ? Hover : Ink);
            auto prev = SelectObject(b.hDC,brush);
            auto pen = SelectObject(b.hDC,GetStockObject(NULL_PEN));
            RoundRect(b.hDC,0,0,r.right,r.bottom,px(20),px(20));
            SelectObject(b.hDC,pen); SelectObject(b.hDC,prev); DeleteObject(brush);
        }
        if (b.CtlID == Minimize || b.CtlID == Close) {
            int x = r.right/2, y = r.bottom/2, d = px(5);
            auto pen = CreatePen(PS_SOLID,std::max(1,px(1)),Ink);
            auto old = SelectObject(b.hDC,pen);
            if (b.CtlID == Close) {
                MoveToEx(b.hDC,x-d,y-d,nullptr); LineTo(b.hDC,x+d,y+d);
                MoveToEx(b.hDC,x+d,y-d,nullptr); LineTo(b.hDC,x-d,y+d);
            } else { MoveToEx(b.hDC,x-d,y,nullptr); LineTo(b.hDC,x+d,y); }
            SelectObject(b.hDC,old); DeleteObject(pen);
        } else {
            wchar_t label[64]{};
            GetWindowTextW(b.hwndItem,label,64);
            text(b.hDC,label,primary ? action : body,primary ? Paper : Ink,r);
        }
        if ((b.itemState & ODS_FOCUS) && !(b.itemState & ODS_NOFOCUSRECT)) {
            InflateRect(&r,-px(5),-px(4));
            auto stroke = CreatePen(PS_SOLID,std::max(1,px(1)),primary ? Paper : Muted);
            auto prevPen = SelectObject(b.hDC,stroke);
            auto prevBrush = SelectObject(b.hDC,GetStockObject(NULL_BRUSH));
            RoundRect(b.hDC,r.left,r.top,r.right,r.bottom,px(12),px(12));
            SelectObject(b.hDC,prevBrush); SelectObject(b.hDC,prevPen); DeleteObject(stroke);
        }
    }
    void add(int id,const wchar_t* label,int x,int y,int w,int h) {
        auto button = CreateWindowExW(0,L"BUTTON",label,WS_CHILD|WS_VISIBLE|WS_TABSTOP|BS_OWNERDRAW,
            px(x),px(y),px(w),px(h),page,reinterpret_cast<HMENU>(static_cast<INT_PTR>(id)),
            GetModuleHandleW(nullptr),nullptr);
        SendMessageW(button,WM_SETFONT,reinterpret_cast<WPARAM>(body),FALSE);
    }
    std::wstring folder;
    void toggle(bool open) {
        expanded = open;
        auto next = static_cast<HBITMAP>(LoadImageW(nullptr,(folder + (open ? L"\\expanded.bmp" : L"\\brand-background.bmp")).c_str(),
            IMAGE_BITMAP,0,0,LR_LOADFROMFILE|LR_CREATEDIBSECTION));
        if (next) { DeleteObject(background); background = next; }
        if (open && background) {
            // GDI edits require an opaque brush. Pre-blend white over each row's
            // own gradient sample so the edit has no visible rectangular seam.
            auto src = CreateCompatibleDC(nullptr);
            auto old = SelectObject(src,background);
            BITMAP bm{}; GetObjectW(background,sizeof(bm),&bm);
            for (int i=0;i<2;i++) {
                auto tint = GetPixel(src,bm.bmWidth/2,MulDiv(fieldTop(i)+15,bm.bmHeight,height));
                auto glass = [](int c) { return (c*3+255*7)/10; };
                fill[i] = RGB(glass(GetRValue(tint)),glass(GetGValue(tint)),glass(GetBValue(tint)));
                DeleteObject(fields[i]);
                fields[i] = CreateSolidBrush(fill[i]);
            }
            SelectObject(src,old); DeleteDC(src);
        }
        if (mode == Setup) SetWindowTextW(GetDlgItem(page,Toggle),open ? L"收起安装位置  ∧" : L"选择安装位置  ∨");
        layout();
        RedrawWindow(page,nullptr,nullptr,RDW_INVALIDATE|RDW_ALLCHILDREN|RDW_UPDATENOW);
    }
};

LRESULT CALLBACK pageProc(HWND hwnd,UINT msg,WPARAM w,LPARAM l,UINT_PTR id,DWORD_PTR data) {
    auto& p = *reinterpret_cast<Page*>(data);
    switch (msg) {
    case WM_WINDOWPOSCHANGING: {
        auto pos = reinterpret_cast<WINDOWPOS*>(l);
        RECT client{}; GetClientRect(p.frame,&client);
        pos->x = pos->y = 0; pos->cx = client.right; pos->cy = client.bottom;
        break;
    }
    case WM_ERASEBKGND: return 1;
    case WM_PAINT: case WM_PRINTCLIENT: {
        PAINTSTRUCT paint{};
        HDC dc = msg == WM_PAINT ? BeginPaint(hwnd,&paint) : reinterpret_cast<HDC>(w);
        RECT r{}; GetClientRect(hwnd,&r);
        p.draw(dc,r);
        if (msg == WM_PAINT) EndPaint(hwnd,&paint);
        return 0;
    }
    case WM_LBUTTONDOWN:
        if (HIWORD(l) < p.px(45)) {
            ReleaseCapture();
            SendMessageW(p.frame,WM_NCLBUTTONDOWN,HTCAPTION,GetMessagePos());
            return 0;
        }
        break;
    case WM_DRAWITEM:
        if (l && reinterpret_cast<DRAWITEMSTRUCT*>(l)->CtlType == ODT_BUTTON) {
            p.button(*reinterpret_cast<DRAWITEMSTRUCT*>(l)); return TRUE;
        }
        break;
    case WM_CTLCOLOREDIT:
        for (int i=0;i<2;i++) {
            if (reinterpret_cast<HWND>(l) == p.paths[i] && p.fields[i]) {
                auto dc = reinterpret_cast<HDC>(w);
                SetTextColor(dc,Ink);
                SetBkColor(dc,p.fill[i]);
                return reinterpret_cast<LRESULT>(p.fields[i]);
            }
        }
        break;
    case WM_COMMAND:
        if (p.expanded) {
            for (int i=0;i<2;i++) {
                if (reinterpret_cast<HWND>(l) == p.paths[i]) {
                    if (HIWORD(w) == EN_CHANGE) SetWindowTextW(p.errors[i],L"");
                    if (HIWORD(w) == EN_CHANGE || HIWORD(w) == EN_SETFOCUS || HIWORD(w) == EN_KILLFOCUS)
                        InvalidateRect(hwnd,nullptr,FALSE);
                }
                if (reinterpret_cast<HWND>(l) == p.browse[i] &&
                    (HIWORD(w) == BN_SETFOCUS || HIWORD(w) == BN_KILLFOCUS))
                    InvalidateRect(hwnd,nullptr,FALSE);
            }
        }
        if (HIWORD(w) == BN_CLICKED) {
            switch (LOWORD(w)) {
            case Minimize: ShowWindow(p.frame,SW_MINIMIZE); return 0;
            case Close:
                if (p.mode == Finish) {
                    // NSIS disables Cancel after a successful install. Advance without launching.
                    PostMessageW(p.frame,WM_COMMAND,MAKEWPARAM(IDOK,BN_CLICKED),
                        reinterpret_cast<LPARAM>(GetDlgItem(p.frame,IDOK)));
                } else if ((p.mode == Install || p.mode == Update) &&
                    !IsWindowEnabled(GetDlgItem(p.frame,IDCANCEL))) {
                    // Do not interrupt writes. Ask NSIS to skip the launch page on success.
                    HWND frame = p.frame;
                    if (MessageBoxW(frame,L"正在写入文件。要最小化窗口并在完成后自动关闭吗？",
                        L"搞钱办",MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2) == IDYES && IsWindow(hwnd)) {
                        SetPropW(frame,L"GetRichCloseOnSuccess",reinterpret_cast<HANDLE>(1));
                        ShowWindow(frame,SW_MINIMIZE);
                    }
                } else {
                    PostMessageW(p.frame,WM_CLOSE,0,0);
                }
                return 0;
            case Toggle: p.toggle(!p.expanded); return 0;
            case Primary:
                if (p.mode == Finish)
                    SetPropW(p.frame,L"GetRichLaunchRequested",reinterpret_cast<HANDLE>(1));
                PostMessageW(p.frame,WM_COMMAND,MAKEWPARAM(IDOK,BN_CLICKED),
                    reinterpret_cast<LPARAM>(GetDlgItem(p.frame,IDOK)));
                return 0;
            }
        }
        break;
    case WM_APP+72:
        if (l && (p.mode == Install || p.mode == Update)) {
            p.stage = reinterpret_cast<const wchar_t*>(l);
            SetWindowTextW(hwnd,p.stage.c_str());
            InvalidateRect(hwnd,nullptr,FALSE);
        }
        return 0;
    case WM_APP+71: p.toggle(true); return 0;
    case WM_NCDESTROY:
        RemoveWindowSubclass(hwnd,pageProc,id);
        delete &p;
        break;
    }
    return DefSubclassProc(hwnd,msg,w,l);
}

LRESULT CALLBACK frameProc(HWND hwnd,UINT msg,WPARAM w,LPARAM l,UINT_PTR id,DWORD_PTR data) {
    if (msg == WM_NCDESTROY) RemoveWindowSubclass(hwnd,frameProc,id);
    if (msg == WM_SIZE && w != SIZE_MINIMIZED) {
        auto page = FindWindowExW(hwnd,nullptr,L"#32770",nullptr);
        if (page) SetWindowPos(page,HWND_TOP,0,0,LOWORD(l),HIWORD(l),SWP_NOACTIVATE);
    }
    return DefSubclassProc(hwnd,msg,w,l);
}
}

// NSIS Unicode plugin ABI. The bundler uses the x86 Unicode NSIS stub.
// /NOUNLOAD keeps the subclass callbacks mapped until the installer exits.
extern "C" void __cdecl Attach(HWND frame,int,wchar_t*,Stack** stack,void*) {
    auto p = new Page;
    p->frame = frame;
    p->page = handle(stack);
    p->mode = _wtoi(pop(stack).c_str());
    p->folder = pop(stack);
    p->version = pop(stack);
    p->arch = pop(stack);
    if (p->mode == Setup) {
        for (int i=0;i<2;i++) {
            p->paths[i] = handle(stack);
            p->browse[i] = handle(stack);
            p->errors[i] = handle(stack);
        }
    }
    if (!IsWindow(p->page)) { delete p; return; }
    MONITORINFO monitor{sizeof(monitor)};
    GetMonitorInfoW(MonitorFromWindow(frame,MONITOR_DEFAULTTONEAREST),&monitor);
    auto work = monitor.rcWork;
    int sw = work.right-work.left, sh = work.bottom-work.top;
    p->scale = std::min({static_cast<int>(GetDpiForWindow(frame))*100,
        (sw-16)*9600/width,(sh-16)*9600/height});
    p->fonts();
    if (GetWindowLongW(frame,GWL_STYLE) & WS_CAPTION) {
        SetWindowLongW(frame,GWL_STYLE,(GetWindowLongW(frame,GWL_STYLE) &
            ~(WS_CAPTION|WS_THICKFRAME|WS_SYSMENU|WS_MAXIMIZEBOX))|WS_POPUP|WS_CLIPCHILDREN);
        SetWindowLongW(frame,GWL_EXSTYLE,GetWindowLongW(frame,GWL_EXSTYLE) &
            ~(WS_EX_DLGMODALFRAME|WS_EX_CLIENTEDGE|WS_EX_WINDOWEDGE));
        int cx = p->px(width), cy = p->px(height);
        SetWindowPos(frame,nullptr,work.left+(sw-cx)/2,work.top+(sh-cy)/2,cx,cy,
            SWP_FRAMECHANGED|SWP_NOZORDER|SWP_NOACTIVATE);
        SetWindowRgn(frame,CreateRoundRectRgn(0,0,cx+1,cy+1,p->px(26),p->px(26)),TRUE);
        SetWindowSubclass(frame,frameProc,1,0);
    }
    for (int id : {1,2,3,1018,1028}) {
        HWND ctl = GetDlgItem(frame,id);
        if (id != 1018) SetWindowPos(ctl,nullptr,-500,-500,0,0,SWP_NOZORDER|SWP_NOACTIVATE);
        ShowWindow(ctl,SW_HIDE);
    }
    SetWindowLongW(p->page,GWL_STYLE,GetWindowLongW(p->page,GWL_STYLE)|WS_CLIPCHILDREN);
    SetWindowSubclass(p->page,pageProc,1,reinterpret_cast<DWORD_PTR>(p));
    p->add(Minimize,L"最小化",412,0,44,45);
    p->add(Close,L"关闭",456,0,44,45);
    if (p->mode == Setup) {
        p->add(Toggle,L"选择安装位置",165,333,170,34);
        for (int i=0;i<2;i++) {
            HWND edit = p->paths[i];
            SetWindowLongW(edit,GWL_EXSTYLE,GetWindowLongW(edit,GWL_EXSTYLE) & ~WS_EX_CLIENTEDGE);
            SetWindowLongW(edit,GWL_STYLE,(GetWindowLongW(edit,GWL_STYLE) & ~WS_BORDER) | ES_AUTOHSCROLL);
            SetWindowPos(edit,nullptr,0,0,0,0,SWP_FRAMECHANGED|SWP_NOSIZE|SWP_NOMOVE|SWP_NOZORDER|SWP_NOACTIVATE);
            SendMessageW(edit,WM_SETFONT,reinterpret_cast<WPARAM>(p->small),FALSE);
            SendMessageW(edit,EM_SETMARGINS,EC_LEFTMARGIN|EC_RIGHTMARGIN,0);
            SetWindowLongW(p->browse[i],GWL_STYLE,GetWindowLongW(p->browse[i],GWL_STYLE)|BS_NOTIFY);
            SetWindowTextW(p->browse[i],i ? L"浏览数据存储目录" : L"浏览安装目录");
            SendMessageW(p->browse[i],BM_SETSTYLE,BS_OWNERDRAW,FALSE);
        }
    }
    if (p->mode == Finish || p->mode == Setup)
        p->add(Primary,p->mode == Setup ? L"立即安装" : L"打开搞钱办",155,378,190,42);
    p->toggle(false);
}

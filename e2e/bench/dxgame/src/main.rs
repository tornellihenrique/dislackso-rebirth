// A stand-in game the way real ones present: a borderless full-screen window
// with a flip-model swap chain, a GPU-heavy pixel shader drawn in many draws.
// Args: iterations seconds borderless|fsflip|exclusive vsync|novsync x,y,w,h
// texture-MB working-set-MB; all optional. Prints "fps N fg 0|1" every second
// (fg: it has the focus).
use std::time::{Duration, Instant};
use windows::core::*;
use windows::Win32::Foundation::*;
use windows::Win32::Graphics::Direct3D::Fxc::*;
use windows::Win32::Graphics::Direct3D::*;
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::*;
use windows::Win32::Graphics::Dxgi::*;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::*;

extern "system" fn wndproc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    unsafe {
        if msg == WM_DESTROY {
            PostQuitMessage(0);
            return LRESULT(0);
        }
        DefWindowProcW(hwnd, msg, w, l)
    }
}

fn compile(src: &str, entry: PCSTR, target: PCSTR) -> ID3DBlob {
    unsafe {
        let mut code = None;
        let mut errors = None;
        let r = D3DCompile(
            src.as_ptr() as *const _,
            src.len(),
            None,
            None,
            None,
            entry,
            target,
            D3DCOMPILE_OPTIMIZATION_LEVEL3,
            0,
            &mut code,
            Some(&mut errors),
        );
        if r.is_err() {
            if let Some(e) = errors {
                let msg = std::slice::from_raw_parts(
                    e.GetBufferPointer() as *const u8,
                    e.GetBufferSize(),
                );
                panic!("{}", String::from_utf8_lossy(msg));
            }
            panic!("compile failed");
        }
        code.unwrap()
    }
}

fn blob(b: &ID3DBlob) -> &[u8] {
    unsafe { std::slice::from_raw_parts(b.GetBufferPointer() as *const u8, b.GetBufferSize()) }
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let iters: u32 = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(300);
    let seconds: u64 = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(60);
    // borderless (flip model in a full-screen window), fsflip (flip model in
    // full-screen state), exclusive (legacy blt model in exclusive full screen).
    let mode = args.get(3).cloned().unwrap_or_else(|| "borderless".into());
    // vsync waits for the display; novsync keeps the GPU full with no gaps.
    let sync: u32 = if args.get(4).map(|s| s == "novsync").unwrap_or(false) {
        0
    } else {
        1
    };
    unsafe {
        let instance = GetModuleHandleW(None)?;
        let class = w!("dxgame");
        let wc = WNDCLASSW {
            lpfnWndProc: Some(wndproc),
            hInstance: instance.into(),
            lpszClassName: class,
            hCursor: LoadCursorW(None, IDC_ARROW)?,
            ..Default::default()
        };
        RegisterClassW(&wc);
        // "x,y,w,h" for a window beside other apps; the whole screen otherwise.
        let geometry: Vec<i32> = args
            .get(5)
            .map(|g| g.split(',').filter_map(|n| n.parse().ok()).collect())
            .unwrap_or_default();
        // Textures kept in video memory and sampled in turn, as a game with high
        // texture settings does.
        let vram_mb: u32 = args.get(6).and_then(|s| s.parse().ok()).unwrap_or(0);
        // How much of it each frame's textures come from, MB; the rest is
        // touched now and then, like textures of places out of view.
        let working_mb: u32 = args.get(7).and_then(|s| s.parse().ok()).unwrap_or(vram_mb);
        let (x, y, w, h) = match geometry[..] {
            [x, y, w, h] => (x, y, w, h),
            _ => (
                0,
                0,
                GetSystemMetrics(SM_CXSCREEN),
                GetSystemMetrics(SM_CYSCREEN),
            ),
        };
        let hwnd = CreateWindowExW(
            WINDOW_EX_STYLE(0),
            class,
            w!("Stand-in game"),
            WS_POPUP | WS_VISIBLE,
            x,
            y,
            w,
            h,
            None,
            None,
            instance,
            None,
        )?;
        // Windows lets a process take the foreground once it has had input:
        // a tap of Alt, as when a game is launched by clicking it.
        use windows::Win32::UI::Input::KeyboardAndMouse::*;
        keybd_event(VK_MENU.0 as u8, 0, KEYBD_EVENT_FLAGS(0), 0);
        keybd_event(VK_MENU.0 as u8, 0, KEYEVENTF_KEYUP, 0);
        let _ = SetForegroundWindow(hwnd);

        // Like a game on a laptop with two GPUs: the high-performance one.
        let factory6: IDXGIFactory6 = CreateDXGIFactory2(DXGI_CREATE_FACTORY_FLAGS(0))?;
        let adapter: IDXGIAdapter1 =
            factory6.EnumAdapterByGpuPreference(0, DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE)?;
        let name = adapter.GetDesc1()?.Description;
        println!(
            "adapter {}",
            String::from_utf16_lossy(&name).trim_end_matches('\0')
        );
        let mut device = None;
        let mut context = None;
        D3D11CreateDevice(
            &adapter,
            D3D_DRIVER_TYPE_UNKNOWN,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_FLAG(0),
            Some(&[D3D_FEATURE_LEVEL_11_0]),
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            Some(&mut context),
        )?;
        let device: ID3D11Device = device.unwrap();
        let context: ID3D11DeviceContext = context.unwrap();
        let dxgi: IDXGIDevice = device.cast()?;
        let factory: IDXGIFactory2 = dxgi.GetAdapter()?.GetParent()?;
        let desc = DXGI_SWAP_CHAIN_DESC1 {
            Width: w as u32,
            Height: h as u32,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            BufferUsage: DXGI_USAGE_RENDER_TARGET_OUTPUT,
            BufferCount: 2,
            SwapEffect: if mode == "exclusive" {
                DXGI_SWAP_EFFECT_DISCARD
            } else {
                DXGI_SWAP_EFFECT_FLIP_DISCARD
            },
            ..Default::default()
        };
        let swap = factory.CreateSwapChainForHwnd(&device, hwnd, &desc, None, None)?;
        if mode != "borderless" {
            swap.SetFullscreenState(TRUE, None)?;
            swap.ResizeBuffers(0, 0, 0, DXGI_FORMAT_UNKNOWN, DXGI_SWAP_CHAIN_FLAG(0))?;
        }
        println!("mode {}", mode);
        let back: ID3D11Texture2D = swap.GetBuffer(0)?;
        let mut rtv = None;
        device.CreateRenderTargetView(&back, None, Some(&mut rtv))?;
        let rtv = rtv.unwrap();

        let vs_src = "float4 main(uint id : SV_VertexID) : SV_Position { float2 p = float2((id << 1) & 2, id & 2); return float4(p * 2 - 1, 0, 1); }";
        let ps_src = format!(
            "cbuffer C : register(b0) {{ float t; float2 r; float pad; }};
             Texture2D tex[8] : register(t0);
             SamplerState smp : register(s0);
             float4 main(float4 pos : SV_Position) : SV_Target {{
               float2 z = pos.xy / r * 3 - 1.5 + float2(sin(t * .3), cos(t * .2)) * .3;
               float3 col = 0;
               [loop] for (int i = 0; i < {iters}; i++) {{
                 z = float2(z.x * z.x - z.y * z.y, 2 * z.x * z.y) * .5 + float2(sin(t + i * .01), cos(t * 1.3)) * .7;
                 col += .5 + .5 * cos(float3(0, 2, 4) + length(z) * 3 + t);
               }}
               for (int k = 0; k < 8; k++) col += tex[k].SampleLevel(smp, pos.xy / r, 0).rgb * .01;
               return float4(col / {iters}, 1);
             }}"
        );
        let vs = compile(vs_src, s!("main"), s!("vs_5_0"));
        let ps = compile(&ps_src, s!("main"), s!("ps_5_0"));
        let mut vshader = None;
        device.CreateVertexShader(blob(&vs), None, Some(&mut vshader))?;
        let mut pshader = None;
        device.CreatePixelShader(blob(&ps), None, Some(&mut pshader))?;
        let cb_desc = D3D11_BUFFER_DESC {
            ByteWidth: 16,
            Usage: D3D11_USAGE_DYNAMIC,
            BindFlags: D3D11_BIND_CONSTANT_BUFFER.0 as u32,
            CPUAccessFlags: D3D11_CPU_ACCESS_WRITE.0 as u32,
            ..Default::default()
        };
        let mut cb = None;
        device.CreateBuffer(&cb_desc, None, Some(&mut cb))?;
        let cb = cb.unwrap();
        let rs_desc = D3D11_RASTERIZER_DESC {
            FillMode: D3D11_FILL_SOLID,
            CullMode: D3D11_CULL_NONE,
            ScissorEnable: TRUE,
            DepthClipEnable: TRUE,
            ..Default::default()
        };
        let mut textures: Vec<Option<ID3D11ShaderResourceView>> = Vec::new();
        let tex_desc = D3D11_TEXTURE2D_DESC {
            Width: 4096,
            Height: 4096,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: (D3D11_BIND_SHADER_RESOURCE.0 | D3D11_BIND_RENDER_TARGET.0) as u32,
            ..Default::default()
        };
        for i in 0..(vram_mb / 64) {
            let mut tex = None;
            device.CreateTexture2D(&tex_desc, None, Some(&mut tex))?;
            let tex = tex.unwrap();
            let mut view = None;
            device.CreateRenderTargetView(&tex, None, Some(&mut view))?;
            let c = i as f32 * 0.37;
            context.ClearRenderTargetView(
                view.as_ref().unwrap(),
                &[c.sin().abs(), c.cos().abs(), 0.5, 1.0],
            );
            let mut srv = None;
            device.CreateShaderResourceView(&tex, None, Some(&mut srv))?;
            textures.push(srv);
        }
        let smp_desc = D3D11_SAMPLER_DESC {
            Filter: D3D11_FILTER_MIN_MAG_MIP_LINEAR,
            AddressU: D3D11_TEXTURE_ADDRESS_CLAMP,
            AddressV: D3D11_TEXTURE_ADDRESS_CLAMP,
            AddressW: D3D11_TEXTURE_ADDRESS_CLAMP,
            ..Default::default()
        };
        let mut smp = None;
        device.CreateSamplerState(&smp_desc, Some(&mut smp))?;
        println!("textures {} MB", textures.len() * 64);
        let mut next_texture = 0usize;
        let mut far_texture = 0usize;
        let mut frame_no = 0u64;
        let mut rs = None;
        device.CreateRasterizerState(&rs_desc, Some(&mut rs))?;

        let start = Instant::now();
        let mut frames = 0u32;
        let mut since = Instant::now();
        let strips = 64;
        let mut msg = MSG::default();
        while start.elapsed() < Duration::from_secs(seconds) {
            while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                if msg.message == WM_QUIT {
                    return Ok(());
                }
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            context.Map(&cb, 0, D3D11_MAP_WRITE_DISCARD, 0, Some(&mut mapped))?;
            let data = [start.elapsed().as_secs_f32(), w as f32, h as f32, 0.0];
            std::ptr::copy_nonoverlapping(data.as_ptr(), mapped.pData as *mut f32, 4);
            context.Unmap(&cb, 0);
            context.OMSetRenderTargets(Some(&[Some(rtv.clone())]), None);
            context.VSSetShader(vshader.as_ref(), None);
            context.PSSetShader(pshader.as_ref(), None);
            context.PSSetConstantBuffers(0, Some(&[Some(cb.clone())]));
            context.IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
            context.RSSetState(rs.as_ref());
            if !textures.is_empty() {
                let near = ((working_mb / 64) as usize).clamp(8, textures.len());
                let set: Vec<Option<ID3D11ShaderResourceView>> = if frame_no % 30 == 29 {
                    // A texture out of the working set, now and then.
                    (0..8)
                        .map(|k| textures[(far_texture + k) % textures.len()].clone())
                        .collect()
                } else {
                    (0..8)
                        .map(|k| textures[(next_texture + k) % near].clone())
                        .collect()
                };
                if frame_no % 30 == 29 {
                    far_texture = (far_texture + 8) % textures.len();
                } else {
                    next_texture = (next_texture + 8) % near;
                }
                frame_no += 1;
                context.PSSetShaderResources(0, Some(&set));
                context.PSSetSamplers(0, Some(&[smp.clone()]));
            }
            let strip = (h + strips - 1) / strips;
            for i in 0..strips {
                context.RSSetViewports(Some(&[D3D11_VIEWPORT {
                    TopLeftX: 0.0,
                    TopLeftY: 0.0,
                    Width: w as f32,
                    Height: h as f32,
                    MinDepth: 0.0,
                    MaxDepth: 1.0,
                }]));
                context.RSSetScissorRects(Some(&[RECT {
                    left: 0,
                    top: i * strip,
                    right: w,
                    bottom: (i + 1) * strip,
                }]));
                context.Draw(3, 0);
            }
            let _ = swap.Present(sync, DXGI_PRESENT(0));
            frames += 1;
            if since.elapsed() >= Duration::from_secs(1) {
                println!(
                    "fps {} fg {}",
                    frames,
                    (GetForegroundWindow() == hwnd) as u8
                );
                use std::io::Write;
                let _ = std::io::stdout().flush();
                frames = 0;
                since = Instant::now();
            }
        }
    }
    Ok(())
}

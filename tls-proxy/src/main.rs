//! TeleAgent 本地 TLS 指纹对齐代理（学习研究用）。
//!
//! ## 为什么存在
//!
//! Node.js 的 TLS 握手（JA3/JA4 指纹）与任何官方客户端都不同，且 JS 无法伪造
//! 握手层。本进程作为本地透明层插入插件与上游之间：
//!
//! ```text
//! dsh / 插件 shim (Node)
//!    ↓ 明文 HTTP（保留全部 x-* 签名头，不改一字节）
//! 本代理 (127.0.0.1:45678)
//!    ↓ rama + BoringSSL，按浏览器 profile 重放 TLS 握手 + HTTP 头序
//! agent.teleai.com.cn
//! ```
//!
//! 浏览器 profile 来自 rama 内嵌数据库（`ua-embed-profiles`），通过
//! Proxy-Authorization 的用户名标签选择（如 `john-ua_chrome`），
//! 与 rama 官方示例 `http_mitm_proxy_emulate_boring.rs` 同一机制。
//!
//! ## 与官方示例的差异
//!
//! - 无 MITM：入口是**明文 HTTP**（loopback 上，无需生成/信任 CA），
//!   出口才是仿指纹连接；出口证书校验**保持开启**（我们不是中间人）。
//! - 无 CONNECT 隧道：插件只会发普通 POST，直接改写 authority 转发。
//! - SSE 流式响应原样回传（响应体用 streaming body 转发，不缓冲）。
//!
//! ## 环境变量
//!
//! - `LISTEN_ADDR`（默认 `127.0.0.1:45678`）
//! - `UPSTREAM_AUTHORITY`（默认 `agent.teleai.com.cn`）
//! - `PROXY_USER` / `PROXY_PASS`（默认 `john` / `secret`，与 shim 端约定一致）
//! - `PROFILE_LABEL` 仅作文档提示：实际标签由 shim 在 Proxy-Authorization
//!   用户名里携带（如 `john-ua_chrome`）。
//!
//! ## 运行
//!
//! ```sh
//! cargo run --release --features=...   # 见 Cargo.toml，直接 cargo run --release
//! ```

use rama::{
    Layer, Service,
    error::{BoxError, ErrorContext},
    graceful::{GracefulShutdown, Scope},
    http::{
        HeaderName, HeaderValue, Request, Response, StatusCode, Uri,
        client::EasyHttpWebClient,
        layer::{
            map_response_body::MapResponseBodyLayer,
            proxy_auth::ProxyAuthLayer,
            remove_header::{RemoveRequestHeaderLayer, RemoveResponseHeaderLayer},
            trace::TraceLayer,
        },
        server::HttpServer,
    },
    layer::{AddInputExtensionLayer, ConsumeErrLayer},
    net::user::credentials::basic,
    service::{BoxService, service_fn},
    tcp::server::TcpListener,
    telemetry::tracing::{
        self,
        level_filters::LevelFilter,
        subscriber::{EnvFilter, fmt, layer::SubscriberExt, util::SubscriberInitExt},
    },
    tls::boring::client::profile::compiler::ConnectionProfileCompiler,
    tls::client::{ServerVerifyMode, TlsClientConfig},
    ua::{
        layer::emulate::{ProfileEmulateHttpRequestModifierLayer, ProfileEmulateLayer},
        profile::selection::database::UserAgentDatabase,
    },
    utils::mib,
};

use std::{convert::Infallible, sync::Arc};

/// 上游 authority：请求将被改写到这里（路径与查询串保持不变）。
const UPSTREAM_AUTHORITY: &str = "agent.teleai.com.cn";

type EmulatingClient = BoxService<Request, Response, BoxError>;

#[derive(Debug, Clone)]
struct State {
    client: EmulatingClient,
}

#[tokio::main]
async fn main() -> Result<(), BoxError> {
    tracing::subscriber::registry()
        .with(fmt::layer())
        .with(
            EnvFilter::builder()
                .with_default_directive(LevelFilter::INFO.into())
                .from_env_lossy(),
        )
        .init();

    let listen_addr =
        std::env::var("LISTEN_ADDR").unwrap_or_else(|_| "127.0.0.1:45678".to_string());
    let proxy_user = std::env::var("PROXY_USER").unwrap_or_else(|_| "john".to_string());
    let proxy_pass = std::env::var("PROXY_PASS").unwrap_or_else(|_| "secret".to_string());

    let scope = Scope::new().with_default_signal();
    let database =
        Arc::new(UserAgentDatabase::try_embedded().context("load embedded user-agent database")?);
    let state = State {
        client: new_emulating_client(database),
    };

    scope.spawn_task(async move {
        let tcp_service = TcpListener::build()
            .bind_address(listen_addr.clone())
            .await
            .expect("bind tcp listener");

        let http_service = HttpServer::auto().service(Arc::new(
            (
                TraceLayer::new_for_http(),
                ConsumeErrLayer::default(),
                // 标签选择 profile：shim 发送
                // Proxy-Authorization: Basic base64("john-ua_chrome:secret")
                ProxyAuthLayer::new(basic!(proxy_user, proxy_pass))
                    .with_labels::<ProfileSelectorUsernameParser>(),
            )
                .into_layer(
                    (
                        AddInputExtensionLayer::new(state),
                        RemoveRequestHeaderLayer::hop_by_hop(),
                        MapResponseBodyLayer::new_boxed_streaming_body(),
                        RemoveResponseHeaderLayer::hop_by_hop(),
                    )
                        .into_layer(service_fn(forward)),
                ),
        ));

        println!("teleagent-tls-proxy listening on {listen_addr}");
        tcp_service.serve(http_service).await;
    });

    scope.join().await.context("graceful shutdown")?;

    Ok(())
}

/// 改写 authority 并交给模拟客户端：浏览器 profile 在连接器层生效。
async fn forward(req: Request) -> Result<Response, Infallible> {
    let Some(state) = req.extensions().get_ref::<State>().cloned() else {
        return Ok(error_response(StatusCode::INTERNAL_SERVER_ERROR));
    };

    // 改写 URI：origin-form（shim 发来的 Host 是 127.0.0.1）→ 上游 authority。
    // 路径与查询串原样保留（签名覆盖请求体，与 URI 无关；Host 头单独改写）。
    let (mut parts, body) = req.into_parts();
    let pq = parts
        .uri
        .path_and_query()
        .map(|v| v.as_str().to_owned())
        .unwrap_or_else(|| "/".to_string());
    parts.uri = match Uri::builder()
        .scheme("https")
        .authority(UPSTREAM_AUTHORITY)
        .path_and_query(pq)
        .build()
    {
        Ok(uri) => uri,
        Err(err) => {
            tracing::error!("uri rewrite failed: {err:?}");
            return Ok(error_response(StatusCode::INTERNAL_SERVER_ERROR));
        }
    };
    if let Ok(value) = HeaderValue::from_str(UPSTREAM_AUTHORITY) {
        parts.headers.insert(HeaderName::HOST, value);
    }

    match state.client.serve(Request::from_parts(parts, body)).await {
        Ok(resp) => Ok(resp),
        Err(err) => {
            tracing::error!("emulated egress request failed: {err:?}");
            Ok(error_response(StatusCode::BAD_GATEWAY))
        }
    }
}

fn error_response(status: StatusCode) -> Response {
    let mut resp = Response::new(Body::empty());
    *resp.status_mut() = status;
    resp
}

/// 模拟客户端：BoringSSL + 内嵌浏览器 profile（TLS ClientHello + HTTP/2 设置
/// + 请求头序全部来自 profile），与 rama 官方示例同一构造。
fn new_emulating_client(database: Arc<UserAgentDatabase>) -> EmulatingClient {
    // 出口是真实上游，证书校验保持默认开启（官方 MITM 示例因自签 CA 关闭，
    // 我们不是中间人，无需关闭）。
    let tls_config = TlsClientConfig::new();
    let client = EasyHttpWebClient::connector_builder(())
        .with_default_tcp_connector()
        .with_default_dns_connector()
        .without_proxy_support()
        .with_tls_support_using_boringssl(tls_config.clone())
        .map_connector(|connector| {
            ProfileEmulateHttpConnectModifier::new(connector)
                .with_connection_compiler(ConnectionProfileCompiler::new(tls_config))
        })
        .with_default_http_connector()
        // 在连接池化之前擦除深层的模拟连接器类型
        .map_connector(|connector| connector.boxed())
        .with_default_connection_pool()
        .build_client()
        // profile 头（UA / sec-ch-* / accept 等）按所选 profile 即时注入
        .with_jit_layer(ProfileEmulateHttpRequestModifierLayer);

    // profile 由 Proxy-Authorization 用户名标签选择；无标签时回退到
    // 客户端默认 profile（shim 始终携带标签，本回退仅为兜底）。
    ProfileEmulateLayer::new(database).into_layer(client).boxed()
}

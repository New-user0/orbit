/**
 * The objects of the runtime of the compiled binary (Bun 1.4.5) that classifying it walks beyond the ones the check
 * follows and whose members all load and run nothing, each with those members. runtime-surface.ts gives each an entry
 * of `runtimeSurface` with no other member; an object of the walk that holds a member that does more has its entry
 * there instead. The fixture of "classifies every member of the runtime" (test/fixture/runtime-surface.ts) says what
 * the walk takes: the modules of `inertModules`, the prototypes of the functions it reaches and the functions that have
 * members of their own. A key is that of the object the walk found it on, then the member: `global.Array.prototype` is
 * `globalThis.Array.prototype`.
 */
export const inertObjects: Record<string, string> = {
  "Bun.$.Shell.prototype": "constructor cwd env nothrow throws",
  "Bun.$.ShellError.prototype": "arrayBuffer blob bytes constructor initialize json text",
  "Bun.Archive": "length name prototype write",
  "Bun.Archive.prototype": "blob bytes constructor extract files",
  "Bun.Cookie": "from length name parse prototype",
  "Bun.Cookie.prototype":
    "constructor domain expires httpOnly isExpired maxAge name partitioned path sameSite secure serialize toJSON toString value",
  "Bun.CookieMap.prototype":
    "constructor delete entries forEach get has keys set size toJSON toSetCookieHeaders values",
  "Bun.CryptoHasher": "algorithms hash length name prototype",
  "Bun.CryptoHasher.prototype": "algorithm byteLength constructor copy digest update",
  "Bun.FetchSession.prototype": "close constructor fetch",
  "Bun.FileSystemRouter.prototype": "assetPrefix constructor match origin reload routes style",
  "Bun.Glob.prototype": "constructor match scan scanSync",
  "Bun.Image": "backend clipboardChangeCount fromClipboard hasClipboardImage length name prototype",
  "Bun.Image.prototype":
    "avif blob buffer bytes constructor dataurl flip flop heic height jpeg metadata modulate placeholder png resize rotate toBase64 toBuffer webp width write",
  "Bun.MD4": "byteLength hash length name prototype",
  "Bun.MD4.prototype": "byteLength constructor digest update",
  "Bun.MD5": "byteLength hash length name prototype",
  "Bun.MD5.prototype": "byteLength constructor digest update",
  "Bun.RedisClient.prototype":
    "append bitcount bitfield bitop bitpos blmove blmpop blpop brpop brpoplpush bufferedAmount bzmpop bzpopmax bzpopmin client close command config connect connected constructor copy dbsize debug decr decrby del dump duplicate echo eval evalsha exists expire expireat expiretime fcall flushall flushdb function geoadd geodist geohash geopos geosearch geosearchstore get getBuffer getbit getdel getex getrange getset hdel hexists hexpire hexpireat hexpiretime hget hgetall hgetdel hgetex hincrby hincrbyfloat hkeys hlen hmget hmset hpersist hpexpire hpexpireat hpexpiretime hpttl hrandfield hscan hset hsetex hsetnx hstrlen httl hvals incr incrby incrbyfloat info keys lastsave lcs lindex linsert llen lmove lmpop lpop lpos lpush lpushx lrange lrem lset ltrim mget mset msetnx object onclose onconnect persist pexpire pexpireat pexpiretime pfadd pfcount pfmerge ping psetex psubscribe pttl publish pubsub punsubscribe randomkey rename renamenx rpop rpoplpush rpush rpushx sadd scan scard script sdiff sdiffstore select send set setbit setex setnx setrange sinter sintercard sinterstore sismember smembers smismember smove sort spop spublish srandmember srem sscan strlen subscribe substr sunion sunionstore time touch ttl type unlink unsubscribe wait xack xadd xautoclaim xclaim xdel xgroup xinfo xlen xpending xrange xread xreadgroup xrevrange xsetid xtrim zadd zcard zcount zdiff zdiffstore zincrby zinter zintercard zinterstore zlexcount zmpop zmscore zpopmax zpopmin zrandmember zrange zrangebylex zrangebyscore zrangestore zrank zrem zremrangebylex zremrangebyrank zremrangebyscore zrevrange zrevrangebylex zrevrangebyscore zrevrank zscan zscore zunion zunionstore",
  "Bun.S3Client": "delete exists file length list name presign prototype size stat unlink write",
  "Bun.S3Client.prototype": "constructor delete exists file list presign size stat unlink write",
  "Bun.SHA1": "byteLength hash length name prototype",
  "Bun.SHA1.prototype": "byteLength constructor digest update",
  "Bun.SHA224": "byteLength hash length name prototype",
  "Bun.SHA224.prototype": "byteLength constructor digest update",
  "Bun.SHA256": "byteLength hash length name prototype",
  "Bun.SHA256.prototype": "byteLength constructor digest update",
  "Bun.SHA384": "byteLength hash length name prototype",
  "Bun.SHA384.prototype": "byteLength constructor digest update",
  "Bun.SHA512": "byteLength hash length name prototype",
  "Bun.SHA512.prototype": "byteLength constructor digest update",
  "Bun.SHA512_256": "byteLength hash length name prototype",
  "Bun.SHA512_256.prototype": "byteLength constructor digest update",
  "Bun.SQL":
    "MySQLError PostgresError SQLError SQLiteError camel fromCamel fromKebab fromPascal kebab length name pascal prototype toCamel toKebab toPascal",
  "Bun.SQL.fromCamel": "column length name",
  "Bun.SQL.fromKebab": "column length name",
  "Bun.SQL.fromPascal": "column length name",
  "Bun.SQL.toCamel": "column length name",
  "Bun.SQL.toKebab": "column length name",
  "Bun.SQL.toPascal": "column length name",
  "Bun.Terminal.prototype":
    "close closed constructor controlFlags inputFlags localFlags outputFlags ref resize setRawMode unref write",
  "Bun.Transpiler.prototype": "constructor scan scanImports transform transformSync",
  "Bun.WebView": "closeAll length name prototype",
  "Bun.cron": "length name parse remove",
  "Bun.fetch": "length name preconnect",
  "Bun.hash":
    "adler32 cityHash32 cityHash64 crc32 length murmur32v2 murmur32v3 murmur64v2 name rapidhash wyhash xxHash3 xxHash32 xxHash64",
  "Bun.inspect": "custom length name table",
  "Bun.peek": "length name status",
  "Bun.plugin": "clearAll length name",
  "Bun.postgres":
    "array begin beginDistributed close commitDistributed connect distributed end file flush json length listen name notify options reserve rollbackDistributed transaction unsafe",
  "WebAssembly.CompileError.prototype": "constructor message name",
  "WebAssembly.Exception.prototype": "constructor getArg is stack",
  "WebAssembly.Global.prototype": "constructor value valueOf",
  "WebAssembly.Instance.prototype": "constructor exports",
  "WebAssembly.LinkError.prototype": "constructor message name",
  "WebAssembly.Memory.prototype": "buffer constructor grow toFixedLengthBuffer toResizableBuffer",
  "WebAssembly.Module": "customSections exports imports length name prototype",
  "WebAssembly.RuntimeError.prototype": "constructor message name",
  "WebAssembly.SuspendError.prototype": "constructor message name",
  "WebAssembly.Table.prototype": "constructor get grow length set",
  _http_agent: "Agent default globalAgent shouldUseEnvProxy",
  "_http_agent.Agent": "defaultMaxSockets length name prototype",
  "_http_agent.Agent.prototype":
    "addRequest constructor createConnection createSocket destroy getName keepSocketAlive removeSocket reuseSocket",
  _http_client: "ClientRequest default",
  "_http_client.ClientRequest.prototype":
    "_deferToConnect _finish _implicitHeader abort clearTimeout constructor destroy onSocket path setNoDelay setSocketKeepAlive setTimeout",
  _http_common:
    "CRLF HTTPParser MAX_HEADER_PAIRS _checkInvalidHeaderChar _checkIsHttpToken calculateLenientFlags chunkExpression continueExpression default freeParser isLenient kIncomingMessage kSkipPendingData methods parsers prepareError validateHeaderName validateHeaderValue",
  "_http_common.HTTPParser":
    "REQUEST RESPONSE kLenientAll kLenientChunkedLength kLenientDataAfterClose kLenientHeaderValueRelaxed kLenientHeaders kLenientKeepAlive kLenientNone kLenientOptionalCRBeforeLF kLenientOptionalCRLFAfterChunk kLenientOptionalLFAfterCR kLenientSpacesAfterChunkSize kLenientTransferEncoding kLenientVersion kOnBody kOnExecute kOnHeaders kOnHeadersComplete kOnMessageBegin kOnMessageComplete kOnTimeout length name prototype",
  "_http_common.HTTPParser.prototype":
    "close constructor consume duration execute finish free getCurrentBuffer headersCompleted initialize pause remove resume unconsume",
  _http_incoming: "IncomingMessage default kReqShouldKeepAlive readStart readStop",
  "_http_incoming.IncomingMessage.prototype":
    "_addHeaderLine _addHeaderLineDistinct _addHeaderLines _destroy _dump _dumpAndCloseReadable _read aborted connection constructor headers headersDistinct httpVersion httpVersionMajor httpVersionMinor joinDuplicateHeaders method rawHeaders setTimeout signal statusCode statusMessage trailers trailersDistinct upgrade url",
  _http_outgoing:
    "FakeSocket OutgoingMessage default kErrored kHighWaterMark kOutHeaders kRejectNonStandardBodyWrites kSocket kUniqueHeaders parseUniqueHeadersOption validateHeaderName validateHeaderValue",
  "_http_outgoing.FakeSocket.prototype":
    "_destroy _final _read _write address bufferSize connect constructor destroy localAddress localFamily localPort pending readyState ref remoteAddress remoteFamily remotePort resetAndDestroy setKeepAlive setNoDelay setTimeout unref",
  "_http_outgoing.OutgoingMessage.prototype":
    "_finish _flush _flushOutput _headerNames _headers _implicitHeader _isLenientHeaderValidation _renderHeaders _send _storeHeader _writeRaw addTrailers appendHeader closed connection constructor cork destroy end errored flushHeaders getHeader getHeaderNames getHeaders getRawHeaderNames hasHeader headers headersSent pipe removeHeader setHeader setHeaders setTimeout socket uncork writableCorked writableEnded writableFinished writableHighWaterMark writableLength writableNeedDrain writableObjectMode write",
  _http_server: "Server ServerResponse default kConnectionsCheckingInterval",
  "_http_server.Server.prototype":
    "address close closeAllConnections closeIdleConnections constructor getConnections listen listening ref setTimeout unref",
  "_http_server.ServerResponse.prototype":
    "_callPendingCallbacks _ended _finish _hasBody _implicitHeader _removedConnection _removedContLen _send _writeRaw appendHeader assignSocket chunkedEncoding closed connection constructor cork destroy detachSocket emit end flushHeaders headers headersSent removeHeader setHeader setHeaders setTimeout shouldKeepAlive socket statusCode uncork writable writableCorked writableFinished writableHighWaterMark writableLength writableNeedDrain write writeContinue writeEarlyHints writeHead writeInformation writeProcessing",
  _stream_duplex: "default from fromWeb length name prototype toWeb",
  "_stream_duplex.prototype":
    "_write _writev constructor cork destroy destroyed end setDefaultEncoding uncork writable writableBuffer writableCorked writableEnded writableFinished writableHighWaterMark writableLength writableNeedDrain writableObjectMode write",
  _stream_passthrough: "default length name prototype",
  _stream_readable: "ReadableState _fromList default from fromWeb length name prototype toWeb wrap",
  "_stream_readable.ReadableState.prototype":
    "autoDestroy closeEmitted closed constructed dataEmitted decoder defaultEncoding destroyed emitClose emittedReadable encoding endEmitted ended errorEmitted errored flowing multiAwaitDrain needReadable objectMode paused pipesCount readableListening reading readingMore resumeScheduled sync",
  "_stream_readable.prototype":
    "_destroy _read _undestroy addListener closed compose constructor destroy destroyed drop errored every filter find flatMap forEach isPaused iterator map off on pause pipe push read readable readableAborted readableBuffer readableDidRead readableEncoding readableEnded readableFlowing readableHighWaterMark readableLength readableObjectMode reduce removeAllListeners removeListener resume setEncoding some take toArray unpipe unshift wrap",
  _stream_transform: "default length name prototype",
  _stream_wrap:
    "Duplex PassThrough Readable Stream Transform Writable _isArrayBufferView _isUint8Array _uint8ArrayToBuffer addAbortSignal compose default destroy duplexPair eos finished getDefaultHighWaterMark isDestroyed isDisturbed isErrored isReadable isWritable pipeline promises setDefaultHighWaterMark",
  "_stream_wrap.PassThrough.prototype": "_transform constructor",
  "_stream_wrap.Stream":
    "Duplex PassThrough Readable Stream Transform Writable _isArrayBufferView _isUint8Array _uint8ArrayToBuffer addAbortSignal compose destroy duplexPair eos finished getDefaultHighWaterMark isDestroyed isDisturbed isErrored isReadable isWritable length name pipeline promises prototype setDefaultHighWaterMark",
  "_stream_wrap.Stream.prototype": "constructor eventNames pipe",
  "_stream_wrap.Transform.prototype": "_final _read _transform _write constructor",
  "_stream_wrap.Writable": "WritableState fromWeb length name prototype toWeb",
  "_stream_wrap.Writable.prototype":
    "_destroy _undestroy _write _writev closed constructor cork destroy destroyed end errored pipe setDefaultEncoding uncork writable writableAborted writableBuffer writableCorked writableEnded writableFinished writableHighWaterMark writableLength writableNeedDrain writableObjectMode write",
  "_stream_wrap.eos": "finished kEosNodeSynchronousCallback length name",
  _stream_writable: "WritableState default fromWeb toWeb",
  "_stream_writable.WritableState.prototype":
    "afterWriteTickInfo allBuffers allNoop autoDestroy bufferProcessing buffered bufferedRequestCount closeEmitted closed constructed decodeStrings defaultEncoding destroyed emitClose ended ending errorEmitted errored finalCalled finished getBuffer needDrain objectMode prefinished sync writable writecb writing",
  _tls_common: "SecureContext createSecureContext default translatePeerCertificate",
  _tls_wrap: "Server TLSSocket connect createServer default",
  "_tls_wrap.Server.prototype": "constructor getTicketKeys setTicketKeys",
  "_tls_wrap.TLSSocket.prototype":
    "_destroySSL _emitTLSError _final _releaseControl _start _tlsError constructor disableRenegotiation enableTrace exportKeyingMaterial getCertificate getCipher getEphemeralKeyInfo getFinished getPeerCertificate getPeerFinished getPeerX509Certificate getProtocol getSession getSharedSigalgs getTLSTicket getX509Certificate isSessionReused renegotiate setKeyCert setMaxSendFragment setServername setSession ssl",
  assert:
    "Assert AssertionError CallTracker deepEqual deepStrictEqual default doesNotMatch doesNotReject doesNotThrow equal fail ifError length match name notDeepEqual notDeepStrictEqual notEqual notStrictEqual ok partialDeepStrictEqual rejects strict strictEqual throws",
  "assert.Assert.prototype":
    "constructor deepEqual deepStrictEqual doesNotMatch doesNotReject doesNotThrow equal fail ifError match notDeepEqual notDeepStrictEqual notEqual notStrictEqual ok partialDeepStrictEqual rejects strictEqual throws",
  "assert.AssertionError.prototype": "constructor toString",
  "assert.CallTracker.prototype": "calls constructor getCalls report reset verify",
  "assert.strict":
    "Assert AssertionError CallTracker deepEqual deepStrictEqual doesNotMatch doesNotReject doesNotThrow equal fail ifError length match name notDeepEqual notDeepStrictEqual notEqual notStrictEqual ok partialDeepStrictEqual rejects strict strictEqual throws",
  "assert/strict":
    "Assert AssertionError CallTracker deepEqual deepStrictEqual default doesNotMatch doesNotReject doesNotThrow equal fail ifError match notDeepEqual notDeepStrictEqual notEqual notStrictEqual ok partialDeepStrictEqual rejects strict strictEqual throws",
  async_hooks:
    "AsyncLocalStorage AsyncResource asyncWrapProviders createHook default executionAsyncId executionAsyncResource triggerAsyncId",
  "async_hooks.AsyncLocalStorage": "bind length name prototype snapshot",
  "async_hooks.AsyncLocalStorage.prototype":
    "_enable _propagate constructor disable enterWith exit getStore name run withScope",
  "async_hooks.AsyncResource": "bind length name prototype",
  "async_hooks.AsyncResource.prototype":
    "asyncId bind constructor emitAfter emitBefore emitDestroy runInAsyncScope triggerAsyncId",
  buffer:
    "Blob Buffer File INSPECT_MAX_BYTES SlowBuffer atob btoa constants default isAscii isUtf8 kMaxLength kStringMaxLength resolveObjectURL transcode",
  "bun:ffi.JSCallback.prototype": "close constructor",
  "bun:sqlite.Statement.prototype":
    "as columnNames columnTypes constructor declaredTypes finalize isFinalized native paramsCount reader readonly safeIntegers toJSON toString",
  "bun:test":
    "afterAll afterEach beforeAll beforeEach default describe expect expectTypeOf it jest mock onTestFinished setDefaultTimeout setSystemTime spyOn test vi xdescribe xit xtest",
  "bun:test.expect":
    "addSnapshotSerializer any anything arrayContaining assertions closeTo extend hasAssertions length name not objectContaining prototype rejectsTo resolvesTo stringContaining stringMatching unreachable",
  "bun:test.expect.prototype":
    "constructor fail lastCalledWith lastReturnedWith not nthCalledWith nthReturnedWith pass rejects resolves toBe toBeArray toBeArrayOfSize toBeBoolean toBeCalled toBeCalledTimes toBeCalledWith toBeCloseTo toBeDate toBeDefined toBeEmpty toBeEmptyObject toBeEven toBeFalse toBeFalsy toBeFinite toBeFunction toBeGreaterThan toBeGreaterThanOrEqual toBeInstanceOf toBeInteger toBeLessThan toBeLessThanOrEqual toBeNaN toBeNegative toBeNil toBeNull toBeNumber toBeObject toBeOdd toBeOneOf toBePositive toBeString toBeSymbol toBeTrue toBeTruthy toBeTypeOf toBeUndefined toBeValidDate toBeWithin toContain toContainAllKeys toContainAllValues toContainAnyKeys toContainAnyValues toContainEqual toContainKey toContainKeys toContainValue toContainValues toEndWith toEqual toEqualIgnoringWhitespace toHaveBeenCalled toHaveBeenCalledOnce toHaveBeenCalledTimes toHaveBeenCalledWith toHaveBeenLastCalledWith toHaveBeenNthCalledWith toHaveLastReturnedWith toHaveLength toHaveNthReturnedWith toHaveProperty toHaveReturned toHaveReturnedTimes toHaveReturnedWith toInclude toIncludeRepeated toMatch toMatchInlineSnapshot toMatchObject toMatchSnapshot toReturn toSatisfy toStartWith toStrictEqual toThrow toThrowError toThrowErrorMatchingInlineSnapshot toThrowErrorMatchingSnapshot",
  "bun:test.expectTypeOf.prototype":
    "asserts branded constructor constructorParameters exclude extract guards instance items map not omit parameter parameters pick resolves returns thisParameter toBeAny toBeArray toBeBigInt toBeBoolean toBeCallableWith toBeConstructibleWith toBeFunction toBeNever toBeNull toBeNumber toBeObject toBeString toBeSymbol toBeUndefined toBeUnknown toBeVoid toEqualTypeOf toExtend toHaveProperty toMatchObjectType toMatchTypeOf",
  "bun:test.mock": "clearAllMocks length module name restore",
  "bun:wrap":
    "$$typeof __EARLY_RETURN_SENTINEL __MEMO_CACHE_SENTINEL __callDispose __commonJS __decorateElement __decoratorMetadata __decoratorStart __esm __export __exportCjs __exportDefault __exportGetters __exportValue __jsonParse __legacyDecorateClassTS __legacyDecorateParamTS __legacyMetadataTS __merge __name __privateAdd __privateGet __privateIn __privateMethod __privateSet __promiseAll __publicField __reExport __runInitializers __toCommonJS __toESM __using",
  "cluster.Worker.prototype": "constructor destroy disconnect isConnected isDead kill send",
  console:
    "Console _stderr _stdout assert clear count countReset debug default dir dirxml error group groupCollapsed groupEnd info log profile profileEnd record recordEnd screenshot table takeHeapSnapshot time timeEnd timeLog timeStamp trace warn write",
  "console.Console.prototype":
    "assert clear count countReset debug dir dirxml error group groupCollapsed groupEnd info log table time timeEnd timeLog trace warn",
  constants:
    "COPYFILE_EXCL COPYFILE_FICLONE COPYFILE_FICLONE_FORCE DH_CHECK_P_NOT_PRIME DH_CHECK_P_NOT_SAFE_PRIME DH_NOT_SUITABLE_GENERATOR DH_UNABLE_TO_CHECK_GENERATOR E2BIG EACCES EADDRINUSE EADDRNOTAVAIL EAFNOSUPPORT EAGAIN EALREADY EBADF EBADMSG EBUSY ECANCELED ECHILD ECONNABORTED ECONNREFUSED ECONNRESET EDEADLK EDESTADDRREQ EDOM EEXIST EFAULT EFBIG EHOSTUNREACH EIDRM EILSEQ EINPROGRESS EINTR EINVAL EIO EISCONN EISDIR ELOOP EMFILE EMLINK EMSGSIZE ENAMETOOLONG ENETDOWN ENETRESET ENETUNREACH ENFILE ENGINE_METHOD_ALL ENGINE_METHOD_CIPHERS ENGINE_METHOD_DH ENGINE_METHOD_DIGESTS ENGINE_METHOD_DSA ENGINE_METHOD_EC ENGINE_METHOD_NONE ENGINE_METHOD_PKEY_ASN1_METHS ENGINE_METHOD_PKEY_METHS ENGINE_METHOD_RAND ENGINE_METHOD_RSA ENOBUFS ENODATA ENODEV ENOENT ENOEXEC ENOLCK ENOLINK ENOMEM ENOMSG ENOPROTOOPT ENOSPC ENOSR ENOSTR ENOSYS ENOTCONN ENOTDIR ENOTEMPTY ENOTSOCK ENOTSUP ENOTTY ENXIO EOPNOTSUPP EOVERFLOW EPERM EPIPE EPROTO EPROTONOSUPPORT EPROTOTYPE ERANGE EROFS ESPIPE ESRCH ETIME ETIMEDOUT ETXTBSY EWOULDBLOCK EXDEV EXTENSIONLESS_FORMAT_JAVASCRIPT EXTENSIONLESS_FORMAT_WASM F_OK OPENSSL_VERSION_NUMBER O_APPEND O_CREAT O_EXCL O_RDONLY O_RDWR O_TRUNC O_WRONLY POINT_CONVERSION_COMPRESSED POINT_CONVERSION_HYBRID POINT_CONVERSION_UNCOMPRESSED PRIORITY_ABOVE_NORMAL PRIORITY_BELOW_NORMAL PRIORITY_HIGH PRIORITY_HIGHEST PRIORITY_LOW PRIORITY_NORMAL RSA_NO_PADDING RSA_PKCS1_OAEP_PADDING RSA_PKCS1_PADDING RSA_PKCS1_PSS_PADDING RSA_PSS_SALTLEN_AUTO RSA_PSS_SALTLEN_DIGEST RSA_PSS_SALTLEN_MAX_SIGN RSA_X931_PADDING R_OK SIGABRT SIGBREAK SIGFPE SIGHUP SIGILL SIGINT SIGKILL SIGQUIT SIGSEGV SIGTERM SIGWINCH SSL_OP_ALL SSL_OP_ALLOW_NO_DHE_KEX SSL_OP_ALLOW_UNSAFE_LEGACY_RENEGOTIATION SSL_OP_CIPHER_SERVER_PREFERENCE SSL_OP_CISCO_ANYCONNECT SSL_OP_COOKIE_EXCHANGE SSL_OP_CRYPTOPRO_TLSEXT_BUG SSL_OP_DONT_INSERT_EMPTY_FRAGMENTS SSL_OP_EPHEMERAL_RSA SSL_OP_LEGACY_SERVER_CONNECT SSL_OP_MICROSOFT_BIG_SSLV3_BUFFER SSL_OP_MICROSOFT_SESS_ID_BUG SSL_OP_MSIE_SSLV2_RSA_PADDING SSL_OP_NETSCAPE_CA_DN_BUG SSL_OP_NETSCAPE_CHALLENGE_BUG SSL_OP_NETSCAPE_DEMO_CIPHER_CHANGE_BUG SSL_OP_NETSCAPE_REUSE_CIPHER_CHANGE_BUG SSL_OP_NO_COMPRESSION SSL_OP_NO_ENCRYPT_THEN_MAC SSL_OP_NO_QUERY_MTU SSL_OP_NO_RENEGOTIATION SSL_OP_NO_SESSION_RESUMPTION_ON_RENEGOTIATION SSL_OP_NO_SSLv2 SSL_OP_NO_SSLv3 SSL_OP_NO_TICKET SSL_OP_NO_TLSv1 SSL_OP_NO_TLSv1_1 SSL_OP_NO_TLSv1_2 SSL_OP_NO_TLSv1_3 SSL_OP_PKCS1_CHECK_1 SSL_OP_PKCS1_CHECK_2 SSL_OP_PRIORITIZE_CHACHA SSL_OP_SINGLE_DH_USE SSL_OP_SINGLE_ECDH_USE SSL_OP_SSLEAY_080_CLIENT_DH_BUG SSL_OP_SSLREF2_REUSE_CERT_TYPE_BUG SSL_OP_TLS_BLOCK_PADDING_BUG SSL_OP_TLS_D5_BUG SSL_OP_TLS_ROLLBACK_BUG S_IFCHR S_IFDIR S_IFIFO S_IFLNK S_IFMT S_IFREG S_IRUSR S_IWUSR TLS1_1_VERSION TLS1_2_VERSION TLS1_3_VERSION TLS1_VERSION UV_DIRENT_BLOCK UV_DIRENT_CHAR UV_DIRENT_DIR UV_DIRENT_FIFO UV_DIRENT_FILE UV_DIRENT_LINK UV_DIRENT_SOCKET UV_DIRENT_UNKNOWN UV_FS_COPYFILE_EXCL UV_FS_COPYFILE_FICLONE UV_FS_COPYFILE_FICLONE_FORCE UV_FS_O_FILEMAP UV_FS_SYMLINK_DIR UV_FS_SYMLINK_JUNCTION WSAEACCES WSAEADDRINUSE WSAEADDRNOTAVAIL WSAEAFNOSUPPORT WSAEALREADY WSAEBADF WSAECANCELLED WSAECONNABORTED WSAECONNREFUSED WSAECONNRESET WSAEDESTADDRREQ WSAEDISCON WSAEDQUOT WSAEFAULT WSAEHOSTDOWN WSAEHOSTUNREACH WSAEINPROGRESS WSAEINTR WSAEINVAL WSAEINVALIDPROCTABLE WSAEINVALIDPROVIDER WSAEISCONN WSAELOOP WSAEMFILE WSAEMSGSIZE WSAENAMETOOLONG WSAENETDOWN WSAENETRESET WSAENETUNREACH WSAENOBUFS WSAENOMORE WSAENOPROTOOPT WSAENOTCONN WSAENOTEMPTY WSAENOTSOCK WSAEOPNOTSUPP WSAEPFNOSUPPORT WSAEPROCLIM WSAEPROTONOSUPPORT WSAEPROTOTYPE WSAEPROVIDERFAILEDINIT WSAEREFUSED WSAEREMOTE WSAESHUTDOWN WSAESOCKTNOSUPPORT WSAESTALE WSAETIMEDOUT WSAETOOMANYREFS WSAEUSERS WSAEWOULDBLOCK WSANOTINITIALISED WSASERVICE_NOT_FOUND WSASYSCALLFAILURE WSASYSNOTREADY WSATYPE_NOT_FOUND WSAVERNOTSUPPORTED WSA_E_CANCELLED WSA_E_NO_MORE W_OK X_OK default defaultCipherList defaultCoreCipherList",
  crypto:
    "Certificate Cipheriv Decipheriv DiffieHellman DiffieHellmanGroup ECDH Hash Hmac KeyObject Sign Verify X509Certificate argon2 argon2Sync checkPrime checkPrimeSync constants createCipheriv createDecipheriv createDiffieHellman createDiffieHellmanGroup createECDH createHash createHmac createPrivateKey createPublicKey createSecretKey createSign createVerify default diffieHellman fips generateKey generateKeyPair generateKeyPairSync generateKeySync generatePrime generatePrimeSync getCipherInfo getCiphers getCurves getDiffieHellman getFips getHashes getRandomValues hash hkdf hkdfSync pbkdf2 pbkdf2Sync privateDecrypt privateEncrypt prng pseudoRandomBytes publicDecrypt publicEncrypt randomBytes randomFill randomFillSync randomInt randomUUID randomUUIDv7 rng scrypt scryptSync secureHeapUsed setEngine setFips sign subtle timingSafeEqual verify webcrypto",
  "crypto.Certificate": "exportChallenge exportPublicKey length name prototype verifySpkac",
  "crypto.Cipheriv.prototype": "_flush _transform constructor final getAuthTag setAAD setAutoPadding update",
  "crypto.Decipheriv.prototype": "_flush _transform constructor final setAAD setAuthTag setAutoPadding update",
  "crypto.DiffieHellman.prototype":
    "computeSecret constructor generateKeys getGenerator getPrime getPrivateKey getPublicKey setPrivateKey setPublicKey",
  "crypto.DiffieHellmanGroup.prototype":
    "computeSecret constructor generateKeys getGenerator getPrime getPrivateKey getPublicKey",
  "crypto.ECDH": "convertKey length name prototype",
  "crypto.ECDH.prototype":
    "computeSecret constructor generateKeys getPrivateKey getPublicKey setPrivateKey setPublicKey",
  "crypto.Hash.prototype": "_flush _transform constructor copy digest update",
  "crypto.Hmac.prototype": "_flush _transform constructor digest update",
  "crypto.KeyObject": "from length name prototype",
  "crypto.KeyObject.prototype": "constructor equals type",
  "crypto.Sign.prototype": "_write constructor sign update",
  "crypto.Verify.prototype": "_write constructor update verify",
  "crypto.X509Certificate.prototype":
    "ca checkEmail checkHost checkIP checkIssued checkPrivateKey constructor fingerprint fingerprint256 fingerprint512 infoAccess issuer issuerCertificate keyUsage publicKey raw serialNumber signatureAlgorithm signatureAlgorithmOid subject subjectAltName toJSON toLegacyObject toString validFrom validFromDate validTo validToDate verify",
  dgram: "Socket createSocket default",
  "dgram.Socket.prototype":
    "_bindState _handle _healthCheck _queue _receiving _reuseAddr _stopReceiving addMembership addSourceSpecificMembership address bind close connect constructor disconnect dropMembership dropSourceSpecificMembership getRecvBufferSize getSendBufferSize getSendQueueCount getSendQueueSize ref remoteAddress send sendto setBroadcast setMulticastInterface setMulticastLoopback setMulticastTTL setRecvBufferSize setSendBufferSize setTTL unref",
  diagnostics_channel: "Channel channel default hasSubscribers subscribe tracingChannel unsubscribe",
  "diagnostics_channel.Channel.prototype":
    "bindStore constructor hasSubscribers publish runStores subscribe unbindStore unsubscribe",
  dns: "ADDRCONFIG ADDRGETNETWORKPARAMS ALL BADFAMILY BADFLAGS BADHINTS BADNAME BADQUERY BADRESP BADSTR CANCELLED CONNREFUSED DESTRUCTION EOF FILE FORMERR LOADIPHLPAPI NODATA NOMEM NONAME NOTFOUND NOTIMP NOTINITIALIZED REFUSED Resolver SERVFAIL TIMEOUT V4MAPPED default getDefaultResultOrder getServers lookup lookupService promises resolve resolve4 resolve6 resolveAny resolveCaa resolveCname resolveMx resolveNaptr resolveNs resolvePtr resolveSoa resolveSrv resolveTxt reverse setDefaultResultOrder setServers",
  "dns.Resolver.prototype":
    "cancel constructor getServers resolve resolve4 resolve6 resolveAny resolveCaa resolveCname resolveMx resolveNaptr resolveNs resolvePtr resolveSoa resolveSrv resolveTxt reverse setLocalAddress setServers",
  "dns/promises":
    "ADDRGETNETWORKPARAMS BADFAMILY BADFLAGS BADHINTS BADNAME BADQUERY BADRESP BADSTR CANCELLED CONNREFUSED DESTRUCTION EOF FILE FORMERR LOADIPHLPAPI NODATA NOMEM NONAME NOTFOUND NOTIMP NOTINITIALIZED REFUSED Resolver SERVFAIL TIMEOUT default getDefaultResultOrder getServers lookup lookupService resolve resolve4 resolve6 resolveAny resolveCaa resolveCname resolveMx resolveNaptr resolveNs resolvePtr resolveSoa resolveSrv resolveTxt reverse setDefaultResultOrder setServers",
  "dns/promises.Resolver.prototype":
    "cancel constructor getServers resolve resolve4 resolve6 resolveAny resolveCaa resolveCname resolveMx resolveNaptr resolveNs resolvePtr resolveSoa resolveSrv resolveTxt reverse setLocalAddress setServers",
  domain: "_stack active create createDomain default",
  events:
    "EventEmitter EventEmitterAsyncResource addAbortListener captureRejectionSymbol captureRejections default defaultMaxListeners errorMonitor getEventListeners getMaxListeners init listenerCount on once prototype setMaxListeners usingDomains",
  "events.EventEmitter":
    "EventEmitter EventEmitterAsyncResource addAbortListener captureRejectionSymbol captureRejections defaultMaxListeners errorMonitor getEventListeners getMaxListeners init kMaxEventTargetListeners kMaxEventTargetListenersWarned length listenerCount name on once prototype setMaxListeners usingDomains",
  "events.EventEmitter.prototype":
    "_eventsCount addListener constructor emit eventNames getMaxListeners listenerCount listeners off on once prependListener prependOnceListener rawListeners removeAllListeners removeListener setMaxListeners",
  "events.EventEmitterAsyncResource.prototype": "asyncId asyncResource constructor emit emitDestroy triggerAsyncId",
  fs: "Dir Dirent F_OK FileReadStream FileWriteStream R_OK ReadStream Stats Utf8Stream W_OK WriteStream X_OK _toUnixTimestamp access accessSync appendFile appendFileSync chmod chmodSync chown chownSync close closeSync constants copyFile copyFileSync cp cpSync createReadStream createWriteStream default exists existsSync fchmod fchmodSync fchown fchownSync fdatasync fdatasyncSync fstat fstatSync fsync fsyncSync ftruncate ftruncateSync futimes futimesSync glob globSync lchmod lchmodSync lchown lchownSync link linkSync lstat lstatSync lutimes lutimesSync mkdir mkdirSync mkdtemp mkdtempDisposableSync mkdtempSync open openAsBlob openSync opendir opendirSync promises read readFile readFileSync readSync readdir readdirSync readlink readlinkSync readv readvSync realpath realpathSync rename renameSync rm rmSync rmdir rmdirSync stat statSync statfs statfsSync symlink symlinkSync truncate truncateSync unlink unlinkSync unwatchFile utimes utimesSync watch watchFile write writeFile writeFileSync writeSync writev writevSync",
  "fs.Dir.prototype": "close closeSync constructor path read readSync",
  "fs.Dirent.prototype":
    "constructor isBlockDevice isCharacterDevice isDirectory isFIFO isFile isSocket isSymbolicLink",
  "fs.FileReadStream.prototype": "_construct _destroy _read autoClose close constructor open pending",
  "fs.FileWriteStream.prototype":
    "_construct _destroy _write _writev autoClose close constructor destroySoon open pending",
  "fs.Stats.prototype":
    "atime birthtime constructor ctime isBlockDevice isCharacterDevice isDirectory isFIFO isFile isSocket isSymbolicLink mtime",
  "fs.Utf8Stream.prototype":
    "append constructor contentMode destroy end fd file flush flushSync fsync maxLength minLength mkdir mode periodicFlush reopen sync write writing",
  "fs.realpath": "length name native",
  "fs.realpathSync": "length name native",
  "fs/promises":
    "access appendFile chmod chown close constants copyFile cp default exists fchmod fchown fdatasync fstat fsync ftruncate futimes glob lchmod lchown link lstat lutimes mkdir mkdtemp mkdtempDisposable open opendir read readFile readdir readlink readv realpath rename rm rmdir stat statfs symlink truncate unlink utimes watch write writeFile writev",
  "global.AbortController.prototype": "abort constructor signal",
  "global.AbortSignal": "abort any length name prototype timeout",
  "global.AbortSignal.prototype": "aborted constructor onabort reason throwIfAborted",
  "global.AggregateError.prototype": "constructor message name",
  "global.Array": "from fromAsync isArray length name of prototype",
  "global.Array.prototype":
    "at concat constructor copyWithin entries every fill filter find findIndex findLast findLastIndex flat flatMap forEach includes indexOf join keys lastIndexOf length map pop push reduce reduceRight reverse shift slice some sort splice toLocaleString toReversed toSorted toSpliced toString unshift values with",
  "global.ArrayBuffer": "isView length name prototype",
  "global.ArrayBuffer.prototype":
    "byteLength constructor detached maxByteLength resizable resize slice transfer transferToFixedLength",
  "global.AsyncDisposableStack.prototype": "adopt constructor defer disposeAsync disposed move use",
  "global.BigInt": "asIntN asUintN length name prototype",
  "global.BigInt.prototype": "constructor toLocaleString toString valueOf",
  "global.BigInt64Array": "BYTES_PER_ELEMENT length name prototype",
  "global.BigInt64Array.prototype": "BYTES_PER_ELEMENT constructor",
  "global.BigUint64Array": "BYTES_PER_ELEMENT length name prototype",
  "global.BigUint64Array.prototype": "BYTES_PER_ELEMENT constructor",
  "global.Boolean.prototype": "constructor toString valueOf",
  "global.BroadcastChannel.prototype": "close constructor name onmessage onmessageerror postMessage ref unref",
  "global.Buffer":
    "alloc allocUnsafe allocUnsafeSlow byteLength compare concat copyBytesFrom from isBuffer isEncoding length name poolSize prototype",
  "global.Buffer.prototype":
    "asciiSlice asciiWrite base64Slice base64Write base64urlSlice base64urlWrite compare constructor copy equals fill hexSlice hexWrite includes indexOf inspect lastIndexOf latin1Slice latin1Write offset parent readBigInt64 readBigInt64BE readBigInt64LE readBigUInt64 readBigUInt64BE readBigUInt64LE readBigUint64BE readBigUint64LE readDouble readDoubleBE readDoubleLE readFloat readFloatBE readFloatLE readInt16 readInt16BE readInt16LE readInt32 readInt32BE readInt32LE readInt8 readIntBE readIntLE readUInt16BE readUInt16LE readUInt32BE readUInt32LE readUInt8 readUIntBE readUIntLE readUint16BE readUint16LE readUint32BE readUint32LE readUint8 readUintBE readUintLE slice subarray swap16 swap32 swap64 toJSON toLocaleString toString ucs2Slice ucs2Write utf16leSlice utf16leWrite utf8Slice utf8Write write writeBigInt64BE writeBigInt64LE writeBigUInt64BE writeBigUInt64LE writeBigUint64BE writeBigUint64LE writeDouble writeDoubleBE writeDoubleLE writeFloat writeFloatBE writeFloatLE writeInt16BE writeInt16LE writeInt32BE writeInt32LE writeInt8 writeIntBE writeIntLE writeUInt16 writeUInt16BE writeUInt16LE writeUInt32 writeUInt32BE writeUInt32LE writeUInt8 writeUIntBE writeUIntLE writeUint16 writeUint16BE writeUint16LE writeUint32 writeUint32BE writeUint32LE writeUint8 writeUintBE writeUintLE",
  "global.BuildError.prototype": "column constructor level line message name notes position toJSON toString",
  "global.ByteLengthQueuingStrategy.prototype": "constructor highWaterMark size",
  "global.CloseEvent.prototype": "code constructor reason wasClean",
  "global.CompressionStream.prototype": "constructor readable writable",
  "global.CountQueuingStrategy.prototype": "constructor highWaterMark size",
  "global.Crypto.prototype": "constructor getRandomValues randomUUID subtle timingSafeEqual",
  "global.CryptoKey.prototype": "algorithm constructor extractable type usages",
  "global.CustomEvent.prototype": "constructor detail initCustomEvent",
  "global.DOMException":
    "ABORT_ERR DATA_CLONE_ERR DOMSTRING_SIZE_ERR HIERARCHY_REQUEST_ERR INDEX_SIZE_ERR INUSE_ATTRIBUTE_ERR INVALID_ACCESS_ERR INVALID_CHARACTER_ERR INVALID_MODIFICATION_ERR INVALID_NODE_TYPE_ERR INVALID_STATE_ERR NAMESPACE_ERR NETWORK_ERR NOT_FOUND_ERR NOT_SUPPORTED_ERR NO_DATA_ALLOWED_ERR NO_MODIFICATION_ALLOWED_ERR QUOTA_EXCEEDED_ERR SECURITY_ERR SYNTAX_ERR TIMEOUT_ERR TYPE_MISMATCH_ERR URL_MISMATCH_ERR VALIDATION_ERR WRONG_DOCUMENT_ERR length name prototype",
  "global.DOMException.prototype":
    "ABORT_ERR DATA_CLONE_ERR DOMSTRING_SIZE_ERR HIERARCHY_REQUEST_ERR INDEX_SIZE_ERR INUSE_ATTRIBUTE_ERR INVALID_ACCESS_ERR INVALID_CHARACTER_ERR INVALID_MODIFICATION_ERR INVALID_NODE_TYPE_ERR INVALID_STATE_ERR NAMESPACE_ERR NETWORK_ERR NOT_FOUND_ERR NOT_SUPPORTED_ERR NO_DATA_ALLOWED_ERR NO_MODIFICATION_ALLOWED_ERR QUOTA_EXCEEDED_ERR SECURITY_ERR SYNTAX_ERR TIMEOUT_ERR TYPE_MISMATCH_ERR URL_MISMATCH_ERR VALIDATION_ERR WRONG_DOCUMENT_ERR code constructor message name",
  "global.DataView": "BYTES_PER_ELEMENT length name prototype",
  "global.DataView.prototype":
    "buffer byteLength byteOffset constructor getBigInt64 getBigUint64 getFloat16 getFloat32 getFloat64 getInt16 getInt32 getInt8 getUint16 getUint32 getUint8 setBigInt64 setBigUint64 setFloat16 setFloat32 setFloat64 setInt16 setInt32 setInt8 setUint16 setUint32 setUint8",
  "global.Date": "UTC length name now parse prototype",
  "global.Date.prototype":
    "constructor getDate getDay getFullYear getHours getMilliseconds getMinutes getMonth getSeconds getTime getTimezoneOffset getUTCDate getUTCDay getUTCFullYear getUTCHours getUTCMilliseconds getUTCMinutes getUTCMonth getUTCSeconds getYear setDate setFullYear setHours setMilliseconds setMinutes setMonth setSeconds setTime setUTCDate setUTCFullYear setUTCHours setUTCMilliseconds setUTCMinutes setUTCMonth setUTCSeconds setYear toDateString toGMTString toISOString toJSON toLocaleDateString toLocaleString toLocaleTimeString toString toTemporalInstant toTimeString toUTCString valueOf",
  "global.DecompressionStream.prototype": "constructor readable writable",
  "global.DisposableStack.prototype": "adopt constructor defer dispose disposed move use",
  "global.Error": "appendStackTrace captureStackTrace isError length name prepareStackTrace prototype stackTraceLimit",
  "global.Error.prototype": "constructor message name toString",
  "global.ErrorEvent.prototype": "colno constructor error filename lineno message",
  "global.EvalError.prototype": "constructor message name",
  "global.Event": "AT_TARGET BUBBLING_PHASE CAPTURING_PHASE NONE length name prototype",
  "global.Event.prototype":
    "AT_TARGET BUBBLING_PHASE CAPTURING_PHASE NONE bubbles cancelBubble cancelable composed composedPath constructor currentTarget defaultPrevented eventPhase initEvent preventDefault returnValue srcElement stopImmediatePropagation stopPropagation target timeStamp type",
  "global.EventTarget.prototype": "addEventListener constructor dispatchEvent removeEventListener",
  "global.File.prototype":
    "arrayBuffer bytes constructor delete exists formData image json lastModified name size slice stat stream text type unlink write writer",
  "global.FinalizationRegistry.prototype": "constructor register unregister",
  "global.Float16Array": "BYTES_PER_ELEMENT length name prototype",
  "global.Float16Array.prototype": "BYTES_PER_ELEMENT constructor",
  "global.Float32Array": "BYTES_PER_ELEMENT length name prototype",
  "global.Float32Array.prototype": "BYTES_PER_ELEMENT constructor",
  "global.Float64Array": "BYTES_PER_ELEMENT length name prototype",
  "global.Float64Array.prototype": "BYTES_PER_ELEMENT constructor",
  "global.FormData": "from length name prototype",
  "global.FormData.prototype": "append constructor delete entries forEach get getAll has keys length set toJSON values",
  "global.Function.prototype": "apply arguments bind call caller constructor length name toString",
  "global.HTMLRewriter.prototype": "constructor on onDocument transform",
  "global.Headers.prototype":
    "append constructor count delete entries forEach get getAll getSetCookie has keys set toJSON values",
  "global.Int16Array": "BYTES_PER_ELEMENT length name prototype",
  "global.Int16Array.prototype": "BYTES_PER_ELEMENT constructor",
  "global.Int32Array": "BYTES_PER_ELEMENT length name prototype",
  "global.Int32Array.prototype": "BYTES_PER_ELEMENT constructor",
  "global.Int8Array": "BYTES_PER_ELEMENT length name prototype",
  "global.Int8Array.prototype": "BYTES_PER_ELEMENT constructor",
  "global.Iterator": "concat from length name prototype zip zipKeyed",
  "global.Iterator.prototype":
    "chunks constructor drop every filter find flatMap forEach includes join map reduce some take toArray windows",
  "global.Map": "groupBy length name prototype",
  "global.Map.prototype":
    "clear constructor delete entries forEach get getOrInsert getOrInsertComputed has keys set size values",
  "global.MessageChannel.prototype": "constructor port1 port2",
  "global.MessageEvent.prototype": "constructor data initMessageEvent lastEventId origin ports source",
  "global.MessagePort.prototype": "close constructor hasRef onmessage onmessageerror postMessage ref start unref",
  "global.Number":
    "EPSILON MAX_SAFE_INTEGER MAX_VALUE MIN_SAFE_INTEGER MIN_VALUE NEGATIVE_INFINITY NaN POSITIVE_INFINITY isFinite isInteger isNaN isSafeInteger length name parseFloat parseInt prototype",
  "global.Number.prototype": "constructor toExponential toFixed toLocaleString toPrecision toString valueOf",
  "global.Object":
    "assign create defineProperties defineProperty entries freeze fromEntries getOwnPropertyDescriptor getOwnPropertyDescriptors getOwnPropertyNames getOwnPropertySymbols getPrototypeOf groupBy hasOwn is isExtensible isFrozen isSealed keys length name preventExtensions prototype seal setPrototypeOf values",
  "global.Object.prototype":
    "__defineGetter__ __defineSetter__ __lookupGetter__ __lookupSetter__ __proto__ constructor hasOwnProperty isPrototypeOf propertyIsEnumerable toLocaleString toString valueOf",
  "global.Performance.prototype":
    "clearMarks clearMeasures clearResourceTimings constructor eventLoopUtilization getEntries getEntriesByName getEntriesByType mark markResourceTiming measure nodeTiming onresourcetimingbufferfull setResourceTimingBufferSize timeOrigin timerify timing toJSON",
  "global.PerformanceEntry.prototype": "constructor duration entryType name startTime toJSON",
  "global.PerformanceMark.prototype": "constructor detail toJSON",
  "global.PerformanceMeasure.prototype": "constructor detail toJSON",
  "global.PerformanceObserver": "length name prototype supportedEntryTypes",
  "global.PerformanceObserver.prototype": "constructor disconnect observe takeRecords",
  "global.PerformanceObserverEntryList.prototype": "constructor getEntries getEntriesByName getEntriesByType",
  "global.PerformanceResourceTiming.prototype":
    "connectEnd connectStart constructor decodedBodySize domainLookupEnd domainLookupStart encodedBodySize fetchStart initiatorType nextHopProtocol redirectEnd redirectStart requestStart responseEnd responseStart secureConnectionStart serverTiming toJSON transferSize workerStart",
  "global.PerformanceServerTiming.prototype": "constructor description duration name toJSON",
  "global.PerformanceTiming.prototype":
    "connectEnd connectStart constructor domComplete domContentLoadedEventEnd domContentLoadedEventStart domInteractive domLoading domainLookupEnd domainLookupStart fetchStart loadEventEnd loadEventStart navigationStart redirectEnd redirectStart requestStart responseEnd responseStart secureConnectionStart toJSON unloadEventEnd unloadEventStart",
  "global.Promise": "all allSettled any length name prototype race reject resolve try withResolvers",
  "global.Promise.prototype": "catch constructor finally then",
  "global.Proxy": "length name revocable",
  "global.RangeError.prototype": "constructor message name",
  "global.ReadableByteStreamController.prototype": "byobRequest close constructor desiredSize enqueue error",
  "global.ReadableStream": "from length name prototype",
  "global.ReadableStream.prototype":
    "blob bytes cancel constructor getReader json locked pipeThrough pipeTo tee text values",
  "global.ReadableStreamBYOBReader.prototype": "cancel closed constructor read releaseLock",
  "global.ReadableStreamBYOBRequest.prototype": "constructor respond respondWithNewView view",
  "global.ReadableStreamDefaultController.prototype": "close constructor desiredSize enqueue error",
  "global.ReadableStreamDefaultReader.prototype": "cancel closed constructor read readMany releaseLock",
  "global.ReferenceError.prototype": "constructor message name",
  "global.RegExp":
    "$& $' $* $+ $1 $2 $3 $4 $5 $6 $7 $8 $9 $_ $` escape input lastMatch lastParen leftContext length multiline name prototype rightContext",
  "global.RegExp.prototype":
    "compile constructor dotAll exec flags global hasIndices ignoreCase multiline source sticky test toString unicode unicodeSets",
  "global.Request.prototype":
    "arrayBuffer blob body bodyUsed bytes cache clone constructor credentials destination formData headers integrity json method mode redirect referrer referrerPolicy signal text textStream url",
  "global.ResolveError.prototype":
    "code column constructor importKind level line message name position referrer requireStack specifier stack toJSON toString",
  "global.Response": "error json length name prototype redirect",
  "global.Response.prototype":
    "arrayBuffer blob body bodyUsed bytes clone constructor formData headers json ok redirected status statusText text textStream type url",
  "global.Set.prototype":
    "add clear constructor delete difference entries forEach has intersection isDisjointFrom isSubsetOf isSupersetOf keys size symmetricDifference union values",
  "global.SharedArrayBuffer.prototype": "byteLength constructor grow growable maxByteLength slice",
  "global.String": "fromCharCode fromCodePoint length name prototype raw",
  "global.String.prototype":
    "anchor at big blink bold charAt charCodeAt codePointAt concat constructor endsWith fixed fontcolor fontsize includes indexOf isWellFormed italics lastIndexOf length link localeCompare match matchAll normalize padEnd padStart repeat replace replaceAll search slice small split startsWith strike sub substr substring sup toLocaleLowerCase toLocaleUpperCase toLowerCase toString toUpperCase toWellFormed trim trimEnd trimLeft trimRight trimStart valueOf",
  "global.SubtleCrypto": "length name prototype supports",
  "global.SubtleCrypto.prototype":
    "constructor decapsulateBits decapsulateKey decrypt deriveBits deriveKey digest encapsulateBits encapsulateKey encrypt exportKey generateKey getPublicKey importKey sign unwrapKey verify wrapKey",
  "global.SuppressedError.prototype": "constructor message name",
  "global.Symbol":
    "asyncDispose asyncIterator dispose for hasInstance isConcatSpreadable iterator keyFor length match matchAll name prototype replace search species split toPrimitive toStringTag unscopables",
  "global.Symbol.prototype": "constructor description toString valueOf",
  "global.SyntaxError.prototype": "constructor message name",
  "global.TextDecoder.prototype": "constructor decode encoding fatal ignoreBOM",
  "global.TextDecoderStream.prototype": "constructor encoding fatal ignoreBOM readable writable",
  "global.TextEncoder.prototype": "constructor encode encodeInto encoding",
  "global.TextEncoderStream.prototype": "constructor encoding readable writable",
  "global.TransformStream.prototype": "constructor readable writable",
  "global.TransformStreamDefaultController.prototype": "constructor desiredSize enqueue error terminate",
  "global.TypeError.prototype": "constructor message name",
  "global.URIError.prototype": "constructor message name",
  "global.URL": "canParse createObjectURL length name parse prototype revokeObjectURL",
  "global.URL.prototype":
    "constructor hash host hostname href origin password pathname port protocol search searchParams toJSON toString username",
  "global.URLPattern.prototype":
    "constructor exec hasRegExpGroups hash hostname password pathname port protocol search test username",
  "global.URLSearchParams.prototype":
    "append constructor delete entries forEach get getAll has keys length set size sort toJSON toString values",
  "global.Uint16Array": "BYTES_PER_ELEMENT length name prototype",
  "global.Uint16Array.prototype": "BYTES_PER_ELEMENT constructor",
  "global.Uint32Array": "BYTES_PER_ELEMENT length name prototype",
  "global.Uint32Array.prototype": "BYTES_PER_ELEMENT constructor",
  "global.Uint8Array": "BYTES_PER_ELEMENT fromBase64 fromHex length name prototype",
  "global.Uint8Array.prototype": "BYTES_PER_ELEMENT constructor setFromBase64 setFromHex toBase64 toHex",
  "global.Uint8ClampedArray": "BYTES_PER_ELEMENT length name prototype",
  "global.Uint8ClampedArray.prototype": "BYTES_PER_ELEMENT constructor",
  "global.WeakMap.prototype": "constructor delete get getOrInsert getOrInsertComputed has set",
  "global.WeakRef.prototype": "constructor deref",
  "global.WeakSet.prototype": "add constructor delete has",
  "global.WebSocket": "CLOSED CLOSING CONNECTING OPEN length name prototype",
  "global.WebSocket.prototype":
    "CLOSED CLOSING CONNECTING OPEN URL binaryType bufferedAmount close constructor extensions isPaused onclose onerror onmessage onopen pause ping pong protocol readyState resume send terminate url",
  "global.Worker.prototype":
    "constructor cpuUsageInternal getHeapSnapshot getHeapStatistics onerror onmessage onmessageerror postMessage ref startCpuProfileInternal stopCpuProfileInternal terminate threadId unref",
  "global.WritableStream.prototype": "abort close constructor getWriter locked",
  "global.WritableStreamDefaultController.prototype": "constructor error signal",
  "global.WritableStreamDefaultWriter.prototype": "abort close closed constructor desiredSize ready releaseLock write",
  "global.fetch": "length name preconnect",
  http: "Agent ClientRequest CloseEvent IncomingMessage METHODS MessageEvent OutgoingMessage STATUS_CODES Server ServerResponse WebSocket createServer default get globalAgent maxHeaderSize request setGlobalProxyFromEnv setMaxIdleHTTPParsers validateHeaderName validateHeaderValue",
  http2:
    "ClientHttp2Session Http2ServerRequest Http2ServerResponse connect constants createSecureServer createServer default getDefaultSettings getPackedSettings getUnpackedSettings performServerHandshake sensitiveHeaders",
  "http2.ClientHttp2Session": "connect length name prototype",
  "http2.ClientHttp2Session.prototype":
    "alpnProtocol close closed connected connecting constructor destroy destroyed encrypted goaway localSettings originSet pendingSettingsAck ping ref remoteSettings request setLocalWindowSize setNextStreamID setTimeout settings socket state type unref",
  "http2.Http2ServerRequest.prototype":
    "_read aborted authority complete connection constructor headers httpVersion httpVersionMajor httpVersionMinor method rawHeaders rawTrailers scheme setTimeout socket stream trailers url",
  "http2.Http2ServerResponse.prototype":
    "_header addTrailers appendHeader connection constructor cork createPushResponse destroy end finished flushHeaders getHeader getHeaderNames getHeaders hasHeader headersSent removeHeader sendDate setHeader setTimeout setTrailer socket statusCode statusMessage stream uncork writableCorked writableEnded writableFinished writableHighWaterMark writableLength writableNeedDrain writableObjectMode write writeContinue writeEarlyHints writeHead writeInformation",
  https: "Agent Server createServer default get globalAgent request",
  "https.Agent.prototype": "_cacheSession _evictSession _getSession constructor createConnection getName",
  "module.SourceMap.prototype": "constructor findEntry findOrigin lineLengths payload",
  net: "BlockList Server Socket SocketAddress Stream _normalizeArgs _setSimultaneousAccepts connect createConnection createServer default getDefaultAutoSelectFamily getDefaultAutoSelectFamilyAttemptTimeout isIP isIPv4 isIPv6 setDefaultAutoSelectFamily setDefaultAutoSelectFamilyAttemptTimeout",
  "net.BlockList": "isBlockList length name prototype",
  "net.BlockList.prototype": "addAddress addRange addSubnet check constructor rules",
  "net.Server.prototype":
    "_emitCloseIfDrained address close constructor getConnections getsockname listen listening ref unref",
  "net.Socket.prototype":
    "_bytesDispatched _connecting _destroy _final _getpeername _getsockname _onTimeout _read _reset _unrefTimer _write _writev address bufferSize bytesWritten connect constructor destroySoon end getTypeOfService localAddress localFamily localPort pause pending read readyState ref remoteAddress remoteFamily remotePort resetAndDestroy resume setKeepAlive setNoDelay setTimeout setTypeOfService unref",
  "net.SocketAddress": "isSocketAddress length name parse prototype",
  "net.SocketAddress.prototype": "address addrfamily constructor family flowlabel port toJSON",
  "node:process.hrtime": "bigint length name",
  "node:process.memoryUsage": "length name rss",
  "node:sqlite.Session.prototype": "changeset close constructor patchset",
  "node:sqlite.StatementSync.prototype":
    "all columns constructor get iterate run setAllowBareNamedParameters setAllowUnknownNamedParameters setReadBigInts setReturnArrays",
  "node:test.describe": "length name only skip todo",
  os: "EOL arch availableParallelism constants cpus default devNull endianness freemem getPriority homedir hostname loadavg machine networkInterfaces platform release setPriority tmpdir totalmem type uptime userInfo version",
  path: "_makeLong basename default delimiter dirname extname format isAbsolute join matchesGlob normalize parse posix relative resolve sep toNamespacedPath win32",
  "path/posix":
    "_makeLong basename default delimiter dirname extname format isAbsolute join matchesGlob normalize parse posix relative resolve sep toNamespacedPath win32",
  "path/win32":
    "_makeLong basename default delimiter dirname extname format isAbsolute join matchesGlob normalize parse posix relative resolve sep toNamespacedPath win32",
  perf_hooks:
    "Performance PerformanceEntry PerformanceMark PerformanceMeasure PerformanceNodeTiming PerformanceObserver PerformanceObserverEntryList PerformanceResourceTiming constants createHistogram default eventLoopUtilization monitorEventLoopDelay performance timerify",
  "perf_hooks.PerformanceNodeTiming.prototype": "constructor duration entryType name startTime toJSON",
  "perf_hooks.PerformanceObserver": "length name prototype supportedEntryTypes",
  "perf_hooks.PerformanceObserver.prototype": "constructor disconnect observe",
  punycode: "decode default encode toASCII toUnicode ucs2 version",
  querystring: "decode default encode escape parse stringify unescape unescapeBuffer",
  readline:
    "Interface clearLine clearScreenDown createInterface cursorTo default emitKeypressEvents moveCursor promises",
  "readline.Interface.prototype":
    "_addHistory _decoder _deleteLeft _deleteLineLeft _deleteLineRight _deleteRight _deleteWordLeft _deleteWordRight _getCursorPos _getDisplayPos _historyNext _historyPrev _insertString _line _line_buffer _moveCursor _normalWrite _oldPrompt _onLine _previousKey _prompt _questionCallback _refreshLine _sawKeyPress _sawReturnAt _setRawMode _tabComplete _ttyWrite _wordLeft _wordRight _writeToOutput constructor question",
  "readline/promises": "Interface Readline createInterface default",
  "readline/promises.Interface.prototype": "constructor question",
  "readline/promises.Readline.prototype": "clearLine clearScreenDown commit constructor cursorTo moveCursor rollback",
  "repl.REPLServer.prototype":
    "_handleError clearBufferedCommand close complete completeOnEditorMode constructor createContext defineCommand displayPrompt resetContext setPrompt setupHistory",
  "repl.writer": "length name options",
  stream:
    "Duplex PassThrough Readable Stream Transform Writable _isArrayBufferView _isUint8Array _uint8ArrayToBuffer addAbortSignal compose default destroy duplexPair eos finished getDefaultHighWaterMark isDestroyed isDisturbed isErrored isReadable isWritable pipeline promises setDefaultHighWaterMark",
  "stream/consumers": "arrayBuffer blob buffer bytes default json text",
  "stream/promises": "default finished pipeline",
  "stream/web":
    "ByteLengthQueuingStrategy CompressionStream CountQueuingStrategy DecompressionStream ReadableByteStreamController ReadableStream ReadableStreamBYOBReader ReadableStreamBYOBRequest ReadableStreamDefaultController ReadableStreamDefaultReader TextDecoderStream TextEncoderStream TransformStream TransformStreamDefaultController WritableStream WritableStreamDefaultController WritableStreamDefaultWriter default",
  string_decoder: "StringDecoder default",
  "string_decoder.StringDecoder.prototype": "constructor encoding end lastChar lastNeed lastTotal text write",
  sys: "MIMEParams MIMEType TextDecoder TextEncoder _errnoException _extend aborted callbackify convertProcessSignalToExitCode debug debuglog default deprecate format formatWithOptions getCallSites getSystemErrorMap getSystemErrorMessage getSystemErrorName inherits inspect isArray isBoolean isBuffer isDate isDeepStrictEqual isError isFunction isNull isNullOrUndefined isNumber isObject isPrimitive isRegExp isString isSymbol isUndefined log parseArgs parseEnv promisify setTraceSigInt stripVTControlCharacters styleText toUSVString types",
  "sys.MIMEParams.prototype": "constructor delete entries get has keys set toJSON toString values",
  "sys.MIMEType.prototype": "constructor essence params subtype toJSON toString type",
  "sys.inspect": "colors custom defaultOptions length name replDefaults styles",
  "sys.promisify": "custom length name",
  timers:
    "active clearImmediate clearInterval clearTimeout default enroll promises setImmediate setInterval setTimeout unenroll",
  "timers/promises": "default scheduler setImmediate setInterval setTimeout",
  tls: "CLIENT_RENEG_LIMIT CLIENT_RENEG_WINDOW DEFAULT_CIPHERS DEFAULT_ECDH_CURVE DEFAULT_MAX_VERSION DEFAULT_MIN_VERSION SecureContext Server TLSSocket checkServerIdentity connect convertALPNProtocols createSecureContext createServer default getCACertificates getCiphers parseCertString rootCertificates setDefaultCACertificates",
  trace_events: "createTracing default getEnabledCategories",
  tty: "ReadStream WriteStream default isatty",
  undici:
    "Agent BalancedPool Client CloseEvent DecoratorHandler Dispatcher EnvHttpProxyAgent ErrorEvent EventSource File FileReader FormData Headers MessageEvent MockAgent MockClient MockPool Pool ProxyAgent RedirectHandler Request Response RetryAgent RetryHandler WebSocket buildConnector caches connect createRedirectInterceptor default deleteCookie errors fetch getCookies getGlobalDispatcher getGlobalOrigin getSetCookies interceptors mockErrors parseMIMEType ping pipeline request serializeAMimeType setCookie setGlobalDispatcher setGlobalOrigin stream upgrade util",
  "undici.Client.prototype": "constructor request",
  "undici.EventSource": "CLOSED CONNECTING OPEN length name prototype",
  "undici.FileReader": "DONE EMPTY LOADING length name prototype",
  "undici.Pool.prototype": "constructor request",
  url: "URL URLPattern URLSearchParams Url default domainToASCII domainToUnicode fileURLToPath fileURLToPathBuffer format parse pathToFileURL resolve resolveObject urlToHttpOptions",
  "url.Url.prototype": "format parse parseHost resolve resolveObject",
  "util/types":
    "default isAnyArrayBuffer isArgumentsObject isArrayBuffer isArrayBufferView isAsyncFunction isBigInt64Array isBigIntObject isBigUint64Array isBooleanObject isBoxedPrimitive isCryptoKey isDataView isDate isEventTarget isExternal isFloat16Array isFloat32Array isFloat64Array isGeneratorFunction isGeneratorObject isInt16Array isInt32Array isInt8Array isKeyObject isMap isMapIterator isModuleNamespaceObject isNativeError isNumberObject isPromise isProxy isRegExp isSet isSetIterator isSharedArrayBuffer isStringObject isSymbolObject isTypedArray isUint16Array isUint32Array isUint8Array isUint8ClampedArray isWeakMap isWeakSet",
  v8: "DefaultDeserializer DefaultSerializer Deserializer GCProfiler Serializer cachedDataVersionTag default deserialize getCppHeapStatistics getHeapCodeStatistics getHeapSnapshot getHeapSpaceStatistics getHeapStatistics isStringOneByteRepresentation promiseHooks serialize setFlagsFromString setHeapSnapshotNearHeapLimit startupSnapshot stopCoverage takeCoverage writeHeapSnapshot",
  "v8.GCProfiler.prototype": "constructor start stop",
  "vm.SourceTextModule.prototype":
    "constructor createCachedData dependencySpecifiers error hasAsyncGraph hasTopLevelAwait instantiate linkRequests moduleRequests status",
  "vm.SyntheticModule.prototype": "constructor link setExport",
  "worker_threads.Worker.prototype":
    "constructor cpuUsage getHeapSnapshot getHeapStatistics performance postMessage ref startCpuProfile startHeapProfile stderr stdin stdout terminate threadId threadName unref",
  ws: "CLOSED CLOSING CONNECTING OPEN Receiver Sender Server WebSocket WebSocketServer createWebSocketStream default extension subprotocol",
  "ws.Server.prototype": "address close completeUpgrade constructor handleUpgrade shouldHandle",
  "ws.WebSocket":
    "CLOSED CLOSING CONNECTING OPEN Receiver Sender Server WebSocket WebSocketServer createWebSocketStream extension length name prototype subprotocol",
  "ws.WebSocket.prototype":
    "CLOSED CLOSING CONNECTING OPEN addEventListener binaryType bufferedAmount close constructor emitClose extensions isPaused onclose onerror onmessage onopen pause ping pong protocol readyState removeEventListener resume send setSocket terminate url",
  zlib: "BrotliCompress BrotliDecompress DEFLATE DEFLATERAW Deflate DeflateRaw GUNZIP GZIP Gunzip Gzip INFLATE INFLATERAW Inflate InflateRaw UNZIP Unzip ZLIB_VERNUM Z_BEST_COMPRESSION Z_BEST_SPEED Z_BLOCK Z_BUF_ERROR Z_DATA_ERROR Z_DEFAULT_CHUNK Z_DEFAULT_COMPRESSION Z_DEFAULT_LEVEL Z_DEFAULT_MEMLEVEL Z_DEFAULT_STRATEGY Z_DEFAULT_WINDOWBITS Z_ERRNO Z_FILTERED Z_FINISH Z_FIXED Z_FULL_FLUSH Z_HUFFMAN_ONLY Z_MAX_CHUNK Z_MAX_LEVEL Z_MAX_MEMLEVEL Z_MAX_WINDOWBITS Z_MEM_ERROR Z_MIN_CHUNK Z_MIN_LEVEL Z_MIN_MEMLEVEL Z_MIN_WINDOWBITS Z_NEED_DICT Z_NO_COMPRESSION Z_NO_FLUSH Z_OK Z_PARTIAL_FLUSH Z_RLE Z_STREAM_END Z_STREAM_ERROR Z_SYNC_FLUSH Z_VERSION_ERROR ZstdCompress ZstdDecompress brotliCompress brotliCompressSync brotliDecompress brotliDecompressSync codes constants crc32 createBrotliCompress createBrotliDecompress createDeflate createDeflateRaw createGunzip createGzip createInflate createInflateRaw createUnzip createZstdCompress createZstdDecompress default deflate deflateRaw deflateRawSync deflateSync gunzip gunzipSync gzip gzipSync inflate inflateRaw inflateRawSync inflateSync unzip unzipSync zstdCompress zstdCompressSync zstdDecompress zstdDecompressSync",
}

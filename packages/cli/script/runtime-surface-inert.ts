/**
 * The objects of the runtime of the compiled binary (Bun 1.4.5) that classifying it walks beyond the ones the check
 * follows and whose members all load and run nothing, each with those members, less the ones that hold a primitive,
 * which the walk leaves out. runtime-surface.ts gives each an entry of `runtimeSurface` with no other member; an object
 * of the walk that holds a member that does more has its entry there instead. The fixture of "classifies every member
 * of the runtime" (test/fixture/runtime-surface.ts) says what the walk takes: the modules of `inertModules`, the
 * prototypes of the functions it reaches and the functions that have members of their own. A key is that of the object
 * the walk found it on, then the member: `global.Array.prototype` is `globalThis.Array.prototype`.
 */
export const inertObjects: Record<string, string> = {
  "Bun.$.Shell.[[Prototype]]": "prototype",
  "Bun.$.Shell.prototype": "constructor cwd env nothrow throws",
  "Bun.$.ShellError.prototype": "arrayBuffer blob bytes constructor initialize json text",
  "Bun.$.ShellPromise": "[Symbol.species] prototype",
  "Bun.Archive": "prototype write",
  "Bun.Archive.prototype": "blob bytes constructor extract files",
  "Bun.CSRF": "generate verify",
  "Bun.Cookie": "from parse prototype",
  "Bun.Cookie.prototype":
    "constructor domain expires httpOnly isExpired maxAge name partitioned path sameSite secure serialize toJSON toString value",
  "Bun.CookieMap.prototype":
    "[Symbol.iterator] constructor delete entries forEach get has keys set size toJSON toSetCookieHeaders values",
  "Bun.CryptoHasher": "algorithms hash prototype",
  "Bun.CryptoHasher.prototype": "algorithm byteLength constructor copy digest update",
  "Bun.FetchSession.prototype": "[Symbol.dispose] close constructor fetch",
  "Bun.FileSystemRouter.prototype": "assetPrefix constructor match origin reload routes style",
  "Bun.Glob.prototype": "constructor match scan scanSync",
  "Bun.Image": "backend clipboardChangeCount fromClipboard hasClipboardImage prototype",
  "Bun.Image.prototype":
    "avif blob buffer bytes constructor dataurl flip flop heic height jpeg metadata modulate placeholder png resize rotate toBase64 toBuffer webp width write",
  "Bun.JSON5": "parse stringify",
  "Bun.JSONC": "parse",
  "Bun.JSONL": "parse parseChunk",
  "Bun.MD4": "byteLength hash prototype",
  "Bun.MD4.prototype": "byteLength constructor digest update",
  "Bun.MD5": "byteLength hash prototype",
  "Bun.MD5.prototype": "byteLength constructor digest update",
  "Bun.RedisClient.prototype":
    "append bitcount bitfield bitop bitpos blmove blmpop blpop brpop brpoplpush bufferedAmount bzmpop bzpopmax bzpopmin client close command config connect connected constructor copy dbsize debug decr decrby del dump duplicate echo eval evalsha exists expire expireat expiretime fcall flushall flushdb function geoadd geodist geohash geopos geosearch geosearchstore get getBuffer getbit getdel getex getrange getset hdel hexists hexpire hexpireat hexpiretime hget hgetall hgetdel hgetex hincrby hincrbyfloat hkeys hlen hmget hmset hpersist hpexpire hpexpireat hpexpiretime hpttl hrandfield hscan hset hsetex hsetnx hstrlen httl hvals incr incrby incrbyfloat info keys lastsave lcs lindex linsert llen lmove lmpop lpop lpos lpush lpushx lrange lrem lset ltrim mget mset msetnx object onclose onconnect persist pexpire pexpireat pexpiretime pfadd pfcount pfmerge ping psetex psubscribe pttl publish pubsub punsubscribe randomkey rename renamenx rpop rpoplpush rpush rpushx sadd scan scard script sdiff sdiffstore select send set setbit setex setnx setrange sinter sintercard sinterstore sismember smembers smismember smove sort spop spublish srandmember srem sscan strlen subscribe substr sunion sunionstore time touch ttl type unlink unsubscribe wait xack xadd xautoclaim xclaim xdel xgroup xinfo xlen xpending xrange xread xreadgroup xrevrange xsetid xtrim zadd zcard zcount zdiff zdiffstore zincrby zinter zintercard zinterstore zlexcount zmpop zmscore zpopmax zpopmin zrandmember zrange zrangebylex zrangebyscore zrangestore zrank zrem zremrangebylex zremrangebyrank zremrangebyscore zrevrange zrevrangebylex zrevrangebyscore zrevrank zscan zscore zunion zunionstore",
  "Bun.S3Client": "delete exists file list presign prototype size stat unlink write",
  "Bun.S3Client.prototype": "constructor delete exists file list presign size stat unlink write",
  "Bun.SHA1": "byteLength hash prototype",
  "Bun.SHA1.prototype": "byteLength constructor digest update",
  "Bun.SHA224": "byteLength hash prototype",
  "Bun.SHA224.prototype": "byteLength constructor digest update",
  "Bun.SHA256": "byteLength hash prototype",
  "Bun.SHA256.prototype": "byteLength constructor digest update",
  "Bun.SHA384": "byteLength hash prototype",
  "Bun.SHA384.prototype": "byteLength constructor digest update",
  "Bun.SHA512": "byteLength hash prototype",
  "Bun.SHA512.prototype": "byteLength constructor digest update",
  "Bun.SHA512_256": "byteLength hash prototype",
  "Bun.SHA512_256.prototype": "byteLength constructor digest update",
  "Bun.SQL":
    "MySQLError PostgresError SQLError SQLiteError camel fromCamel fromKebab fromPascal kebab pascal prototype toCamel toKebab toPascal",
  "Bun.SQL.PostgresError.[[Prototype]]": "prototype",
  "Bun.SQL.PostgresError.prototype.[[Prototype]]": "constructor",
  "Bun.SQL.camel": "column",
  "Bun.SQL.camel.column": "from to",
  "Bun.SQL.fromCamel": "column",
  "Bun.SQL.fromCamel.column": "to",
  "Bun.SQL.fromKebab": "column",
  "Bun.SQL.fromKebab.column": "to",
  "Bun.SQL.fromPascal": "column",
  "Bun.SQL.fromPascal.column": "to",
  "Bun.SQL.kebab": "column",
  "Bun.SQL.kebab.column": "from to",
  "Bun.SQL.pascal": "column",
  "Bun.SQL.pascal.column": "from to",
  "Bun.SQL.toCamel": "column",
  "Bun.SQL.toCamel.column": "from",
  "Bun.SQL.toKebab": "column",
  "Bun.SQL.toKebab.column": "from",
  "Bun.SQL.toPascal": "column",
  "Bun.SQL.toPascal.column": "from",
  "Bun.TOML": "parse stringify",
  "Bun.Transpiler.prototype": "constructor scan scanImports transform transformSync",
  "Bun.WebView": "closeAll prototype",
  "Bun.XML": "parse stringify",
  "Bun.YAML": "parse stringify",
  "Bun.[[Prototype]]": "__esModule",
  "Bun.dns":
    "getCacheStats getServers lookup lookupService prefetch resolve resolveAny resolveCaa resolveCname resolveMx resolveNaptr resolveNs resolvePtr resolveSoa resolveSrv resolveTxt reverse setServers",
  "Bun.fetch": "preconnect",
  "Bun.hash":
    "adler32 cityHash32 cityHash64 crc32 murmur32v2 murmur32v3 murmur64v2 rapidhash wyhash xxHash3 xxHash32 xxHash64",
  "Bun.inspect": "table",
  "Bun.markdown": "ansi html react render",
  "Bun.password": "hash hashSync verify verifySync",
  "Bun.peek": "status",
  "Bun.postgres":
    "[Symbol.asyncDispose] array begin beginDistributed close commitDistributed connect distributed end file flush json listen notify options reserve rollbackDistributed transaction unsafe",
  "Bun.postgres.[[Prototype]]": "constructor",
  "Bun.postgres.options": "[nodejs.util.inspect.custom]",
  "Bun.secrets": "delete get set",
  "Bun.semver": "order satisfies",
  "Bun.unsafe": "arrayBufferToString gcAggressionLevel memoryFootprint mimallocDump setJITPolicy",
  "WebAssembly.CompileError.prototype": "constructor",
  "WebAssembly.Exception.prototype": "constructor getArg is stack",
  "WebAssembly.Global.prototype": "constructor value valueOf",
  "WebAssembly.LinkError.prototype": "constructor",
  "WebAssembly.Memory.prototype": "buffer constructor grow toFixedLengthBuffer toResizableBuffer",
  "WebAssembly.RuntimeError.prototype": "constructor",
  "WebAssembly.SuspendError.prototype": "constructor",
  "WebAssembly.Table.prototype": "constructor get grow length set",
  "WebAssembly.Tag.prototype": "constructor",
  _http_agent: "Agent default globalAgent shouldUseEnvProxy",
  "_http_agent.Agent.prototype":
    "addRequest constructor createConnection createSocket destroy getName keepSocketAlive removeSocket reuseSocket",
  "_http_agent.globalAgent": "_events freeSockets options requests sockets",
  "_http_agent.globalAgent._events": "free newListener",
  _http_client: "ClientRequest default",
  "_http_client.ClientRequest.[[Prototype]]": "prototype",
  "_http_client.ClientRequest.prototype":
    "_deferToConnect _finish _implicitHeader abort clearTimeout constructor destroy onSocket path setNoDelay setSocketKeepAlive setTimeout",
  _http_common:
    "HTTPParser _checkInvalidHeaderChar _checkIsHttpToken calculateLenientFlags chunkExpression continueExpression default freeParser isLenient methods parsers prepareError validateHeaderName validateHeaderValue",
  "_http_common.HTTPParser.prototype":
    "close constructor consume duration execute finish free getCurrentBuffer headersCompleted initialize pause remove resume unconsume",
  "_http_common.parsers": "ctor list",
  "_http_common.parsers.[[Prototype]]": "alloc constructor free",
  _http_incoming: "IncomingMessage default readStart readStop",
  "_http_incoming.IncomingMessage.prototype":
    "_addHeaderLine _addHeaderLineDistinct _addHeaderLines _destroy _dump _dumpAndCloseReadable _read aborted connection constructor headers headersDistinct rawHeaders setTimeout signal trailers trailersDistinct",
  _http_outgoing: "FakeSocket OutgoingMessage default parseUniqueHeadersOption validateHeaderName validateHeaderValue",
  "_http_outgoing.FakeSocket.prototype":
    "_destroy _final _read _write address bufferSize connect constructor destroy localAddress localFamily localPort pending readyState ref remoteAddress remoteFamily remotePort resetAndDestroy setKeepAlive setNoDelay setTimeout unref",
  "_http_outgoing.OutgoingMessage.prototype":
    "[nodejs.rejection] _finish _flush _flushOutput _headerNames _headers _implicitHeader _isLenientHeaderValidation _renderHeaders _send _storeHeader _writeRaw addTrailers appendHeader closed connection constructor cork destroy end errored flushHeaders getHeader getHeaderNames getHeaders getRawHeaderNames hasHeader headers headersSent pipe removeHeader setHeader setHeaders setTimeout socket uncork writableCorked writableEnded writableFinished writableHighWaterMark writableLength writableNeedDrain writableObjectMode write",
  _http_server: "Server ServerResponse default",
  "_http_server.Server.prototype":
    "[Symbol.asyncDispose] [kRealListen] [nodejs.rejection] address close closeAllConnections closeIdleConnections constructor getConnections listen listening ref setTimeout unref",
  "_http_server.ServerResponse.prototype":
    "_callPendingCallbacks _finish _implicitHeader _send _writeRaw appendHeader assignSocket chunkedEncoding closed connection constructor cork destroy detachSocket emit end flushHeaders headers headersSent removeHeader setHeader setHeaders setTimeout shouldKeepAlive socket uncork writable writableCorked writableFinished writableHighWaterMark writableLength writableNeedDrain write writeContinue writeEarlyHints writeHead writeInformation writeProcessing",
  _stream_duplex: "default from fromWeb prototype toWeb",
  "_stream_duplex.prototype":
    "_write constructor cork destroy destroyed end setDefaultEncoding uncork writable writableBuffer writableCorked writableEnded writableFinished writableHighWaterMark writableLength writableNeedDrain writableObjectMode write",
  _stream_passthrough: "default prototype",
  _stream_readable: "ReadableState _fromList default from fromWeb prototype toWeb wrap",
  "_stream_readable.ReadableState.prototype":
    "[kOnConstructed] autoDestroy closeEmitted closed constructed dataEmitted decoder defaultEncoding destroyed emitClose emittedReadable encoding endEmitted ended errorEmitted errored flowing multiAwaitDrain needReadable objectMode paused pipesCount readableListening reading readingMore resumeScheduled sync",
  "_stream_readable.prototype":
    "[Stream.toAsyncStreamable] [Symbol.asyncDispose] [Symbol.asyncIterator] [nodejs.rejection] _destroy _read _undestroy addListener closed compose constructor destroy destroyed drop errored every filter find flatMap forEach isPaused iterator map off on pause pipe push read readable readableAborted readableBuffer readableDidRead readableEncoding readableEnded readableFlowing readableHighWaterMark readableLength readableObjectMode reduce removeAllListeners removeListener resume setEncoding some take toArray unpipe unshift wrap",
  _stream_transform: "default prototype",
  _stream_wrap:
    "Duplex PassThrough Readable Stream Transform Writable _isArrayBufferView _isUint8Array _uint8ArrayToBuffer addAbortSignal compose default destroy duplexPair eos finished getDefaultHighWaterMark isDestroyed isDisturbed isErrored isReadable isWritable pipeline promises setDefaultHighWaterMark",
  "_stream_wrap.PassThrough.prototype": "_transform constructor",
  "_stream_wrap.Stream":
    "Duplex PassThrough Readable Stream Transform Writable _isArrayBufferView _isUint8Array _uint8ArrayToBuffer addAbortSignal compose destroy duplexPair eos finished getDefaultHighWaterMark isDestroyed isDisturbed isErrored isReadable isWritable pipeline promises prototype setDefaultHighWaterMark",
  "_stream_wrap.Stream.prototype": "constructor eventNames pipe",
  "_stream_wrap.Transform.prototype": "_final _read _transform _write constructor",
  "_stream_wrap.Writable": "WritableState [Symbol.hasInstance] fromWeb prototype toWeb",
  "_stream_wrap.Writable.prototype":
    "[Symbol.asyncDispose] [nodejs.rejection] _destroy _undestroy _write closed constructor cork destroy destroyed end errored pipe setDefaultEncoding uncork writable writableAborted writableBuffer writableCorked writableEnded writableFinished writableHighWaterMark writableLength writableNeedDrain writableObjectMode write",
  "_stream_wrap.eos": "[nodejs.util.promisify.custom] finished",
  "_stream_wrap.pipeline": "[nodejs.util.promisify.custom]",
  "_stream_wrap.promises": "finished pipeline",
  _stream_writable: "WritableState default fromWeb toWeb",
  "_stream_writable.WritableState.prototype":
    "[kOnConstructed] afterWriteTickInfo allBuffers allNoop autoDestroy bufferProcessing buffered bufferedRequestCount closeEmitted closed constructed decodeStrings defaultEncoding destroyed emitClose ended ending errorEmitted errored finalCalled finished getBuffer needDrain objectMode prefinished sync writable writecb writing",
  _tls_common: "SecureContext createSecureContext default translatePeerCertificate",
  _tls_wrap: "Server TLSSocket connect createServer default",
  "_tls_wrap.Server.[[Prototype]]": "prototype",
  "_tls_wrap.Server.prototype": "[::buntlsnativesecurecontextctor::] constructor getTicketKeys setTicketKeys",
  "_tls_wrap.Server.prototype.[::buntlsnativesecurecontextctor::]": "createPrivate intern parsePkcs12 prototype",
  "_tls_wrap.Server.prototype.[::buntlsnativesecurecontextctor::].prototype": "_external addCACert constructor",
  "_tls_wrap.TLSSocket.[[Prototype]]": "prototype",
  "_tls_wrap.TLSSocket.prototype":
    "[::buntls::] [::buntlsnativesecurecontextctor::] _destroySSL _emitTLSError _final _releaseControl _start _tlsError constructor disableRenegotiation enableTrace exportKeyingMaterial getCertificate getCipher getEphemeralKeyInfo getFinished getPeerCertificate getPeerFinished getPeerX509Certificate getProtocol getSession getSharedSigalgs getTLSTicket getX509Certificate isSessionReused renegotiate setKeyCert setMaxSendFragment setServername setSession ssl",
  assert:
    "Assert AssertionError CallTracker deepEqual deepStrictEqual default doesNotMatch doesNotReject doesNotThrow equal fail ifError match notDeepEqual notDeepStrictEqual notEqual notStrictEqual ok partialDeepStrictEqual rejects strict strictEqual throws",
  "assert.AssertionError.prototype": "[nodejs.util.inspect.custom] constructor toString",
  "assert.CallTracker.[[Prototype]]": "prototype",
  "assert.CallTracker.prototype": "calls constructor getCalls report reset verify",
  "assert.strict":
    "Assert AssertionError CallTracker deepEqual deepStrictEqual doesNotMatch doesNotReject doesNotThrow equal fail ifError match notDeepEqual notDeepStrictEqual notEqual notStrictEqual ok partialDeepStrictEqual rejects strict strictEqual throws",
  "assert/strict":
    "Assert AssertionError CallTracker deepEqual deepStrictEqual default doesNotMatch doesNotReject doesNotThrow equal fail ifError match notDeepEqual notDeepStrictEqual notEqual notStrictEqual ok partialDeepStrictEqual rejects strict strictEqual throws",
  async_hooks:
    "AsyncLocalStorage AsyncResource asyncWrapProviders createHook default executionAsyncId executionAsyncResource triggerAsyncId",
  "async_hooks.AsyncLocalStorage": "bind prototype snapshot",
  "async_hooks.AsyncLocalStorage.prototype":
    "_enable _propagate constructor disable enterWith exit getStore name run withScope",
  "async_hooks.AsyncResource": "bind prototype",
  "async_hooks.AsyncResource.prototype":
    "asyncId bind constructor emitAfter emitBefore emitDestroy runInAsyncScope triggerAsyncId",
  buffer:
    "Blob Buffer File INSPECT_MAX_BYTES SlowBuffer atob btoa constants default isAscii isUtf8 resolveObjectURL transcode",
  "bun:sqlite.SQLiteError": "[Symbol.hasInstance] prototype",
  "bun:sqlite.Statement.prototype":
    "[Symbol.dispose] [Symbol.iterator] [Symbol.toStringTag] as columnNames columnTypes constructor declaredTypes finalize isFinalized native paramsCount reader readonly safeIntegers toJSON toString",
  "bun:test":
    "afterAll afterEach beforeAll beforeEach default describe expect expectTypeOf it jest mock onTestFinished setDefaultTimeout setSystemTime spyOn test vi xdescribe xit xtest",
  "bun:test.describe.[[Prototype]]":
    "concurrent concurrentIf each failing failingIf if only serial serialIf skip skipIf todo todoIf",
  "bun:test.expect":
    "addSnapshotSerializer any anything arrayContaining assertions closeTo extend hasAssertions not objectContaining prototype rejectsTo resolvesTo stringContaining stringMatching unreachable",
  "bun:test.expect.not.[[Prototype]]":
    "any anything arrayContaining closeTo not objectContaining rejectsTo resolvesTo stringContaining stringMatching",
  "bun:test.expect.prototype":
    "constructor fail lastCalledWith lastReturnedWith not nthCalledWith nthReturnedWith pass rejects resolves toBe toBeArray toBeArrayOfSize toBeBoolean toBeCalled toBeCalledTimes toBeCalledWith toBeCloseTo toBeDate toBeDefined toBeEmpty toBeEmptyObject toBeEven toBeFalse toBeFalsy toBeFinite toBeFunction toBeGreaterThan toBeGreaterThanOrEqual toBeInstanceOf toBeInteger toBeLessThan toBeLessThanOrEqual toBeNaN toBeNegative toBeNil toBeNull toBeNumber toBeObject toBeOdd toBeOneOf toBePositive toBeString toBeSymbol toBeTrue toBeTruthy toBeTypeOf toBeUndefined toBeValidDate toBeWithin toContain toContainAllKeys toContainAllValues toContainAnyKeys toContainAnyValues toContainEqual toContainKey toContainKeys toContainValue toContainValues toEndWith toEqual toEqualIgnoringWhitespace toHaveBeenCalled toHaveBeenCalledOnce toHaveBeenCalledTimes toHaveBeenCalledWith toHaveBeenLastCalledWith toHaveBeenNthCalledWith toHaveLastReturnedWith toHaveLength toHaveNthReturnedWith toHaveProperty toHaveReturned toHaveReturnedTimes toHaveReturnedWith toInclude toIncludeRepeated toMatch toMatchInlineSnapshot toMatchObject toMatchSnapshot toReturn toSatisfy toStartWith toStrictEqual toThrow toThrowError toThrowErrorMatchingInlineSnapshot toThrowErrorMatchingSnapshot",
  "bun:test.expectTypeOf.prototype":
    "asserts branded constructor constructorParameters exclude extract guards instance items map not omit parameter parameters pick resolves returns thisParameter toBeAny toBeArray toBeBigInt toBeBoolean toBeCallableWith toBeConstructibleWith toBeFunction toBeNever toBeNull toBeNumber toBeObject toBeString toBeSymbol toBeUndefined toBeUnknown toBeVoid toEqualTypeOf toExtend toHaveProperty toMatchObjectType toMatchTypeOf",
  "bun:test.jest":
    "advanceTimersByTime advanceTimersToNextTimer clearAllMocks clearAllTimers fn getTimerCount isFakeTimers mock now resetAllMocks restoreAllMocks runAllTimers runOnlyPendingTimers setSystemTime setTimeout spyOn useFakeTimers useRealTimers",
  "bun:test.mock": "clearAllMocks module restore",
  "bun:test.vi":
    "advanceTimersByTime advanceTimersToNextTimer clearAllMocks clearAllTimers fn getTimerCount isFakeTimers mock resetAllMocks restoreAllMocks runAllTimers runOnlyPendingTimers spyOn useFakeTimers useRealTimers",
  "bun:wrap":
    "__callDispose __commonJS __decorateElement __decoratorMetadata __decoratorStart __esm __export __exportCjs __exportDefault __exportGetters __exportValue __jsonParse __legacyDecorateClassTS __legacyDecorateParamTS __legacyMetadataTS __merge __name __privateAdd __privateGet __privateIn __privateMethod __privateSet __promiseAll __publicField __reExport __runInitializers __toCommonJS __toESM __using",
  "child_process.exec": "[nodejs.util.promisify.custom]",
  "child_process.exec.[nodejs.util.promisify.custom]": "[nodejs.util.promisify.custom]",
  "child_process.execFile": "[nodejs.util.promisify.custom]",
  "child_process.execFile.[nodejs.util.promisify.custom]": "[nodejs.util.promisify.custom]",
  "cluster.Worker.prototype": "constructor destroy disconnect isConnected isDead kill send",
  console:
    "Console assert clear count countReset debug default dir dirxml error group groupCollapsed groupEnd info log profile profileEnd record recordEnd screenshot table takeHeapSnapshot time timeEnd timeLog timeStamp trace warn write",
  constants: "default",
  crypto:
    "Certificate Cipheriv Decipheriv DiffieHellman DiffieHellmanGroup ECDH Hash Hmac KeyObject Sign Verify X509Certificate argon2 argon2Sync checkPrime checkPrimeSync constants createCipheriv createDecipheriv createDiffieHellman createDiffieHellmanGroup createECDH createHash createHmac createPrivateKey createPublicKey createSecretKey createSign createVerify default diffieHellman fips generateKey generateKeyPair generateKeyPairSync generateKeySync generatePrime generatePrimeSync getCipherInfo getCiphers getCurves getDiffieHellman getFips getHashes getRandomValues hash hkdf hkdfSync pbkdf2 pbkdf2Sync privateDecrypt privateEncrypt prng pseudoRandomBytes publicDecrypt publicEncrypt randomBytes randomFill randomFillSync randomInt randomUUID randomUUIDv7 rng scrypt scryptSync secureHeapUsed setEngine setFips sign subtle timingSafeEqual verify webcrypto",
  "crypto.Certificate": "exportChallenge exportPublicKey prototype verifySpkac",
  "crypto.Cipheriv.[[Prototype]]": "prototype",
  "crypto.Cipheriv.[[Prototype]].prototype": "_readableState _writableState constructor",
  "crypto.Cipheriv.prototype": "_flush _transform constructor final getAuthTag setAAD setAutoPadding update",
  "crypto.Decipheriv.prototype": "_flush _transform constructor final setAAD setAuthTag setAutoPadding update",
  "crypto.DiffieHellman.prototype":
    "computeSecret constructor generateKeys getGenerator getPrime getPrivateKey getPublicKey setPrivateKey setPublicKey",
  "crypto.DiffieHellmanGroup.prototype":
    "computeSecret constructor generateKeys getGenerator getPrime getPrivateKey getPublicKey",
  "crypto.ECDH": "convertKey prototype",
  "crypto.ECDH.prototype":
    "computeSecret constructor generateKeys getPrivateKey getPublicKey setPrivateKey setPublicKey",
  "crypto.Hash.[[Prototype]]": "prototype",
  "crypto.Hash.prototype": "_flush _transform constructor copy digest update",
  "crypto.Hmac.[[Prototype]]": "prototype",
  "crypto.Hmac.prototype": "_flush _transform constructor digest update",
  "crypto.KeyObject": "from prototype",
  "crypto.KeyObject.prototype": "constructor equals type",
  "crypto.Sign.prototype": "_write constructor sign update",
  "crypto.Verify.prototype": "_write constructor update verify",
  "crypto.X509Certificate.prototype":
    "ca checkEmail checkHost checkIP checkIssued checkPrivateKey constructor fingerprint fingerprint256 fingerprint512 infoAccess issuer issuerCertificate keyUsage publicKey raw serialNumber signatureAlgorithm signatureAlgorithmOid subject subjectAltName toJSON toLegacyObject toString validFrom validFromDate validTo validToDate verify",
  "crypto.generateKeyPair": "[customPromisifyArgs]",
  dgram: "Socket createSocket default",
  "dgram.Socket.prototype":
    "[Symbol.asyncDispose] _bindState _handle _healthCheck _queue _receiving _reuseAddr _stopReceiving addMembership addSourceSpecificMembership address bind close connect constructor disconnect dropMembership dropSourceSpecificMembership getRecvBufferSize getSendBufferSize getSendQueueCount getSendQueueSize ref remoteAddress send sendto setBroadcast setMulticastInterface setMulticastLoopback setMulticastTTL setRecvBufferSize setSendBufferSize setTTL unref",
  diagnostics_channel: "Channel channel default hasSubscribers subscribe tracingChannel unsubscribe",
  "diagnostics_channel.Channel": "[Symbol.hasInstance] prototype",
  "diagnostics_channel.Channel.prototype":
    "bindStore constructor hasSubscribers publish runStores subscribe unbindStore unsubscribe",
  dns: "Resolver default getDefaultResultOrder getServers lookup lookupService promises resolve resolve4 resolve6 resolveAny resolveCaa resolveCname resolveMx resolveNaptr resolveNs resolvePtr resolveSoa resolveSrv resolveTxt reverse setDefaultResultOrder setServers",
  "dns.Resolver.prototype":
    "cancel constructor getServers resolve resolve4 resolve6 resolveAny resolveCaa resolveCname resolveMx resolveNaptr resolveNs resolvePtr resolveSoa resolveSrv resolveTxt reverse setLocalAddress setServers",
  "dns.lookup": "[nodejs.util.promisify.custom]",
  "dns.lookupService": "[nodejs.util.promisify.custom]",
  "dns.promises":
    "Resolver getDefaultResultOrder getServers lookup lookupService resolve resolve4 resolve6 resolveAny resolveCaa resolveCname resolveMx resolveNaptr resolveNs resolvePtr resolveSoa resolveSrv resolveTxt reverse setDefaultResultOrder setServers",
  "dns.resolve": "[nodejs.util.promisify.custom]",
  "dns.resolve4": "[nodejs.util.promisify.custom]",
  "dns.resolve6": "[nodejs.util.promisify.custom]",
  "dns.resolveAny": "[nodejs.util.promisify.custom]",
  "dns.resolveCaa": "[nodejs.util.promisify.custom]",
  "dns.resolveCname": "[nodejs.util.promisify.custom]",
  "dns.resolveMx": "[nodejs.util.promisify.custom]",
  "dns.resolveNaptr": "[nodejs.util.promisify.custom]",
  "dns.resolveNs": "[nodejs.util.promisify.custom]",
  "dns.resolvePtr": "[nodejs.util.promisify.custom]",
  "dns.resolveSoa": "[nodejs.util.promisify.custom]",
  "dns.resolveSrv": "[nodejs.util.promisify.custom]",
  "dns.resolveTxt": "[nodejs.util.promisify.custom]",
  "dns.reverse": "[nodejs.util.promisify.custom]",
  "dns/promises":
    "Resolver default getDefaultResultOrder getServers lookup lookupService resolve resolve4 resolve6 resolveAny resolveCaa resolveCname resolveMx resolveNaptr resolveNs resolvePtr resolveSoa resolveSrv resolveTxt reverse setDefaultResultOrder setServers",
  "dns/promises.Resolver.prototype":
    "cancel constructor getServers resolve resolve4 resolve6 resolveAny resolveCaa resolveCname resolveMx resolveNaptr resolveNs resolvePtr resolveSoa resolveSrv resolveTxt reverse setLocalAddress setServers",
  domain: "_stack create createDomain default",
  events:
    "EventEmitter EventEmitterAsyncResource addAbortListener default getEventListeners getMaxListeners init listenerCount on once prototype setMaxListeners",
  "events.EventEmitter":
    "EventEmitter EventEmitterAsyncResource addAbortListener captureRejections defaultMaxListeners getEventListeners getMaxListeners init listenerCount on once prototype setMaxListeners",
  "events.EventEmitterAsyncResource.prototype": "asyncId asyncResource constructor emit emitDestroy triggerAsyncId",
  "events.prototype":
    "addListener constructor emit eventNames getMaxListeners listenerCount listeners off on once prependListener prependOnceListener rawListeners removeAllListeners removeListener setMaxListeners",
  fs: "Dir Dirent FileReadStream FileWriteStream ReadStream Stats Utf8Stream WriteStream _toUnixTimestamp access accessSync appendFile appendFileSync chmod chmodSync chown chownSync close closeSync constants copyFile copyFileSync cp cpSync createReadStream createWriteStream default exists existsSync fchmod fchmodSync fchown fchownSync fdatasync fdatasyncSync fstat fstatSync fsync fsyncSync ftruncate ftruncateSync futimes futimesSync glob globSync lchown lchownSync link linkSync lstat lstatSync lutimes lutimesSync mkdir mkdirSync mkdtemp mkdtempDisposableSync mkdtempSync open openAsBlob openSync opendir opendirSync promises read readFile readFileSync readSync readdir readdirSync readlink readlinkSync readv readvSync realpath realpathSync rename renameSync rm rmSync rmdir rmdirSync stat statSync statfs statfsSync symlink symlinkSync truncate truncateSync unlink unlinkSync unwatchFile utimes utimesSync watch watchFile write writeFile writeFileSync writeSync writev writevSync",
  "fs.Dir.prototype":
    "[Symbol.asyncDispose] [Symbol.asyncIterator] [Symbol.dispose] close closeSync constructor path read readSync",
  "fs.Dirent.prototype":
    "constructor isBlockDevice isCharacterDevice isDirectory isFIFO isFile isSocket isSymbolicLink",
  "fs.FileReadStream.prototype": "_construct _destroy _read autoClose close constructor open pending",
  "fs.FileWriteStream.prototype":
    "_construct _destroy _write _writev autoClose close constructor destroySoon open pending",
  "fs.Stats.prototype":
    "atime birthtime constructor ctime isBlockDevice isCharacterDevice isDirectory isFIFO isFile isSocket isSymbolicLink mtime",
  "fs.Utf8Stream.prototype":
    "[Symbol.dispose] append constructor contentMode destroy end fd file flush flushSync fsync maxLength minLength mkdir mode periodicFlush reopen sync write writing",
  "fs.exists": "[nodejs.util.promisify.custom]",
  "fs.promises":
    "access appendFile chmod chown close constants copyFile cp exists fchmod fchown fdatasync fstat fsync ftruncate futimes glob lchmod lchown link lstat lutimes mkdir mkdtemp mkdtempDisposable open opendir read readFile readdir readlink readv realpath rename rm rmdir stat statfs symlink truncate unlink utimes watch write writeFile writev",
  "fs.read": "[customPromisifyArgs]",
  "fs.readv": "[customPromisifyArgs]",
  "fs.realpath": "native",
  "fs.realpathSync": "native",
  "fs.write": "[customPromisifyArgs]",
  "fs.writev": "[customPromisifyArgs]",
  "fs/promises":
    "access appendFile chmod chown close constants copyFile cp default exists fchmod fchown fdatasync fstat fsync ftruncate futimes glob lchmod lchown link lstat lutimes mkdir mkdtemp mkdtempDisposable open opendir read readFile readdir readlink readv realpath rename rm rmdir stat statfs symlink truncate unlink utimes watch write writeFile writev",
  "fs/promises.glob.[[Prototype]].prototype": "constructor next return throw",
  "fs/promises.glob.[[Prototype]].prototype.[[Prototype]]": "[Symbol.asyncDispose] [Symbol.asyncIterator]",
  "global.AbortController.prototype": "abort constructor signal",
  "global.AbortSignal": "abort any prototype timeout",
  "global.AbortSignal.prototype": "aborted constructor onabort reason throwIfAborted",
  "global.AggregateError.prototype": "constructor",
  "global.Array": "[Symbol.species] from fromAsync isArray of prototype",
  "global.Array.prototype":
    "[Symbol.iterator] [Symbol.unscopables] at concat constructor copyWithin entries every fill filter find findIndex findLast findLastIndex flat flatMap forEach includes indexOf join keys lastIndexOf map pop push reduce reduceRight reverse shift slice some sort splice toLocaleString toReversed toSorted toSpliced toString unshift values with",
  "global.ArrayBuffer": "[Symbol.species] isView prototype",
  "global.ArrayBuffer.prototype":
    "byteLength constructor detached maxByteLength resizable resize slice transfer transferToFixedLength",
  "global.AsyncDisposableStack.prototype":
    "[Symbol.asyncDispose] adopt constructor defer disposeAsync disposed move use",
  "global.Atomics": "add and compareExchange exchange isLockFree load notify or pause store sub wait waitAsync xor",
  "global.BigInt": "asIntN asUintN prototype",
  "global.BigInt.prototype": "constructor toLocaleString toString valueOf",
  "global.BigInt64Array.prototype": "constructor",
  "global.BigUint64Array.prototype": "constructor",
  "global.Boolean.prototype": "constructor toString valueOf",
  "global.BroadcastChannel.[[Prototype]]": "prototype",
  "global.BroadcastChannel.prototype":
    "[nodejs.util.inspect.custom] close constructor name onmessage onmessageerror postMessage ref unref",
  "global.Buffer":
    "alloc allocUnsafe allocUnsafeSlow byteLength compare concat copyBytesFrom from isBuffer isEncoding prototype",
  "global.Buffer.prototype":
    "[Symbol.species] [nodejs.util.inspect.custom] asciiSlice asciiWrite base64Slice base64Write base64urlSlice base64urlWrite compare constructor copy equals fill hexSlice hexWrite includes indexOf inspect lastIndexOf latin1Slice latin1Write offset parent readBigInt64 readBigInt64BE readBigInt64LE readBigUInt64 readBigUInt64BE readBigUInt64LE readBigUint64BE readBigUint64LE readDouble readDoubleBE readDoubleLE readFloat readFloatBE readFloatLE readInt16 readInt16BE readInt16LE readInt32 readInt32BE readInt32LE readInt8 readIntBE readIntLE readUInt16BE readUInt16LE readUInt32BE readUInt32LE readUInt8 readUIntBE readUIntLE readUint16BE readUint16LE readUint32BE readUint32LE readUint8 readUintBE readUintLE slice subarray swap16 swap32 swap64 toJSON toLocaleString toString ucs2Slice ucs2Write utf16leSlice utf16leWrite utf8Slice utf8Write write writeBigInt64BE writeBigInt64LE writeBigUInt64BE writeBigUInt64LE writeBigUint64BE writeBigUint64LE writeDouble writeDoubleBE writeDoubleLE writeFloat writeFloatBE writeFloatLE writeInt16BE writeInt16LE writeInt32BE writeInt32LE writeInt8 writeIntBE writeIntLE writeUInt16 writeUInt16BE writeUInt16LE writeUInt32 writeUInt32BE writeUInt32LE writeUInt8 writeUIntBE writeUIntLE writeUint16 writeUint16BE writeUint16LE writeUint32 writeUint32BE writeUint32LE writeUint8 writeUintBE writeUintLE",
  "global.BuildError.prototype":
    "[Symbol.toPrimitive] column constructor level line message notes position toJSON toString",
  "global.ByteLengthQueuingStrategy.prototype": "[nodejs.util.inspect.custom] constructor highWaterMark size",
  "global.CloseEvent.[[Prototype]]": "prototype",
  "global.CloseEvent.prototype": "code constructor reason wasClean",
  "global.CompressionStream.prototype": "[nodejs.util.inspect.custom] constructor readable writable",
  "global.CountQueuingStrategy.prototype": "[nodejs.util.inspect.custom] constructor highWaterMark size",
  "global.Crypto.prototype": "constructor getRandomValues randomUUID subtle timingSafeEqual",
  "global.CryptoKey.prototype": "[nodejs.util.inspect.custom] algorithm constructor extractable type usages",
  "global.CustomEvent.prototype": "constructor detail initCustomEvent",
  "global.DOMException.prototype": "code constructor message name",
  "global.DataView.prototype":
    "buffer byteLength byteOffset constructor getBigInt64 getBigUint64 getFloat16 getFloat32 getFloat64 getInt16 getInt32 getInt8 getUint16 getUint32 getUint8 setBigInt64 setBigUint64 setFloat16 setFloat32 setFloat64 setInt16 setInt32 setInt8 setUint16 setUint32 setUint8",
  "global.Date": "UTC now parse prototype",
  "global.Date.prototype":
    "[Symbol.toPrimitive] constructor getDate getDay getFullYear getHours getMilliseconds getMinutes getMonth getSeconds getTime getTimezoneOffset getUTCDate getUTCDay getUTCFullYear getUTCHours getUTCMilliseconds getUTCMinutes getUTCMonth getUTCSeconds getYear setDate setFullYear setHours setMilliseconds setMinutes setMonth setSeconds setTime setUTCDate setUTCFullYear setUTCHours setUTCMilliseconds setUTCMinutes setUTCMonth setUTCSeconds setYear toDateString toGMTString toISOString toJSON toLocaleDateString toLocaleString toLocaleTimeString toString toTemporalInstant toTimeString toUTCString valueOf",
  "global.DecompressionStream.prototype": "[nodejs.util.inspect.custom] constructor readable writable",
  "global.DisposableStack.prototype": "[Symbol.dispose] adopt constructor defer dispose disposed move use",
  "global.Error": "appendStackTrace captureStackTrace isError prepareStackTrace prototype",
  "global.Error.prototype": "constructor toString",
  "global.ErrorEvent.prototype": "colno constructor error filename lineno message",
  "global.EvalError.prototype": "constructor",
  "global.Event.prototype":
    "bubbles cancelBubble cancelable composed composedPath constructor currentTarget defaultPrevented eventPhase initEvent preventDefault returnValue srcElement stopImmediatePropagation stopPropagation target timeStamp type",
  "global.EventTarget.prototype": "addEventListener constructor dispatchEvent removeEventListener",
  "global.File.prototype":
    "arrayBuffer bytes constructor delete exists formData image json lastModified name size slice stat stream text type unlink write writer",
  "global.FinalizationRegistry.prototype": "constructor register unregister",
  "global.Float16Array.prototype": "constructor",
  "global.Float32Array.prototype": "constructor",
  "global.Float64Array.prototype": "constructor",
  "global.FormData": "from prototype",
  "global.FormData.prototype":
    "[Symbol.iterator] append constructor delete entries forEach get getAll has keys length set toJSON values",
  "global.HTMLRewriter.prototype": "constructor on onDocument transform",
  "global.Headers.prototype":
    "[Symbol.iterator] append constructor count delete entries forEach get getAll getSetCookie has keys set toJSON values",
  "global.Int16Array.prototype": "constructor",
  "global.Int32Array.prototype": "constructor",
  "global.Int8Array.[[Prototype]]": "[Symbol.species] from of prototype",
  "global.Int8Array.[[Prototype]].prototype":
    "[Symbol.iterator] [Symbol.toStringTag] at buffer byteLength byteOffset constructor copyWithin entries every fill filter find findIndex findLast findLastIndex forEach includes indexOf join keys lastIndexOf length map reduce reduceRight reverse set slice some sort subarray toLocaleString toReversed toSorted toString values with",
  "global.Int8Array.prototype": "constructor",
  "global.Intl":
    "Collator DateTimeFormat DisplayNames DurationFormat ListFormat Locale NumberFormat PluralRules RelativeTimeFormat Segmenter getCanonicalLocales supportedValuesOf",
  "global.Intl.Collator": "prototype supportedLocalesOf",
  "global.Intl.Collator.prototype": "compare constructor resolvedOptions",
  "global.Intl.DateTimeFormat": "prototype supportedLocalesOf",
  "global.Intl.DateTimeFormat.prototype":
    "constructor format formatRange formatRangeToParts formatToParts resolvedOptions",
  "global.Intl.DisplayNames": "prototype supportedLocalesOf",
  "global.Intl.DisplayNames.prototype": "constructor of resolvedOptions",
  "global.Intl.DurationFormat": "prototype supportedLocalesOf",
  "global.Intl.DurationFormat.prototype": "constructor format formatToParts resolvedOptions",
  "global.Intl.ListFormat": "prototype supportedLocalesOf",
  "global.Intl.ListFormat.prototype": "constructor format formatToParts resolvedOptions",
  "global.Intl.Locale.prototype":
    "baseName calendar caseFirst collation constructor firstDayOfWeek getCalendars getCollations getHourCycles getNumberingSystems getTextInfo getTimeZones getWeekInfo hourCycle language maximize minimize numberingSystem numeric region script toString variants",
  "global.Intl.NumberFormat": "prototype supportedLocalesOf",
  "global.Intl.NumberFormat.prototype":
    "constructor format formatRange formatRangeToParts formatToParts resolvedOptions",
  "global.Intl.PluralRules": "prototype supportedLocalesOf",
  "global.Intl.PluralRules.prototype": "constructor resolvedOptions select selectRange",
  "global.Intl.RelativeTimeFormat": "prototype supportedLocalesOf",
  "global.Intl.RelativeTimeFormat.prototype": "constructor format formatToParts resolvedOptions",
  "global.Intl.Segmenter": "prototype supportedLocalesOf",
  "global.Intl.Segmenter.prototype": "constructor resolvedOptions segment",
  "global.Iterator": "concat from prototype zip zipKeyed",
  "global.Iterator.prototype":
    "[Symbol.dispose] [Symbol.iterator] [Symbol.toStringTag] chunks constructor drop every filter find flatMap forEach includes join map reduce some take toArray windows",
  "global.JSON": "isRawJSON parse rawJSON stringify",
  "global.Map": "[Symbol.species] groupBy prototype",
  "global.Map.prototype":
    "[Symbol.iterator] clear constructor delete entries forEach get getOrInsert getOrInsertComputed has keys set size values",
  "global.Math":
    "abs acos acosh asin asinh atan atan2 atanh cbrt ceil clz32 cos cosh exp expm1 f16round floor fround hypot imul log log10 log1p log2 max min pow random round sign sin sinh sqrt sumPrecise tan tanh trunc",
  "global.MessageChannel.prototype": "constructor port1 port2",
  "global.MessageEvent.prototype": "constructor data initMessageEvent lastEventId origin ports source",
  "global.MessagePort.prototype":
    "[nodejs.util.inspect.custom] close constructor hasRef onmessage onmessageerror postMessage ref start unref",
  "global.MessagePort.prototype.[[Prototype]]":
    "addListener emit eventNames getMaxListeners listenerCount off on once removeAllListeners removeListener setMaxListeners",
  "global.Number": "isFinite isInteger isNaN isSafeInteger parseFloat parseInt prototype",
  "global.Number.prototype": "constructor toExponential toFixed toLocaleString toPrecision toString valueOf",
  "global.Object":
    "assign create defineProperties defineProperty entries freeze fromEntries getOwnPropertyDescriptor getOwnPropertyDescriptors getOwnPropertyNames getOwnPropertySymbols getPrototypeOf groupBy hasOwn is isExtensible isFrozen isSealed keys preventExtensions prototype seal setPrototypeOf values",
  "global.Object.prototype":
    "__defineGetter__ __defineSetter__ __lookupGetter__ __lookupSetter__ __proto__ constructor hasOwnProperty isPrototypeOf propertyIsEnumerable toLocaleString toString valueOf",
  "global.Performance.prototype":
    "clearMarks clearMeasures clearResourceTimings constructor eventLoopUtilization getEntries getEntriesByName getEntriesByType mark markResourceTiming measure nodeTiming onresourcetimingbufferfull setResourceTimingBufferSize timeOrigin timerify timing toJSON",
  "global.PerformanceEntry.prototype":
    "[nodejs.util.inspect.custom] constructor duration entryType name startTime toJSON",
  "global.PerformanceMark.[[Prototype]]": "prototype",
  "global.PerformanceMark.prototype": "constructor detail toJSON",
  "global.PerformanceMeasure.prototype": "constructor detail toJSON",
  "global.PerformanceObserver": "prototype supportedEntryTypes",
  "global.PerformanceObserver.prototype": "constructor disconnect observe takeRecords",
  "global.PerformanceObserverEntryList.prototype": "constructor getEntries getEntriesByName getEntriesByType",
  "global.PerformanceResourceTiming.prototype":
    "connectEnd connectStart constructor decodedBodySize domainLookupEnd domainLookupStart encodedBodySize fetchStart initiatorType nextHopProtocol redirectEnd redirectStart requestStart responseEnd responseStart secureConnectionStart serverTiming toJSON transferSize workerStart",
  "global.PerformanceServerTiming.prototype": "constructor description duration name toJSON",
  "global.PerformanceTiming.prototype":
    "connectEnd connectStart constructor domComplete domContentLoadedEventEnd domContentLoadedEventStart domInteractive domLoading domainLookupEnd domainLookupStart fetchStart loadEventEnd loadEventStart navigationStart redirectEnd redirectStart requestStart responseEnd responseStart secureConnectionStart toJSON unloadEventEnd unloadEventStart",
  "global.Promise": "[Symbol.species] all allSettled any prototype race reject resolve try withResolvers",
  "global.Promise.prototype": "catch constructor finally then",
  "global.Proxy": "revocable",
  "global.RangeError.prototype": "constructor",
  "global.ReadableByteStreamController.prototype":
    "[nodejs.util.inspect.custom] byobRequest close constructor desiredSize enqueue error",
  "global.ReadableStream": "from prototype",
  "global.ReadableStream.prototype":
    "[Symbol.asyncIterator] [nodejs.stream.disturbed] [nodejs.stream.errored] [nodejs.stream.readable] [nodejs.util.inspect.custom] blob bytes cancel constructor getReader json locked pipeThrough pipeTo tee text values",
  "global.ReadableStreamBYOBReader.prototype":
    "[nodejs.util.inspect.custom] cancel closed constructor read releaseLock",
  "global.ReadableStreamBYOBRequest.prototype":
    "[nodejs.util.inspect.custom] constructor respond respondWithNewView view",
  "global.ReadableStreamDefaultController.prototype":
    "[nodejs.util.inspect.custom] close constructor desiredSize enqueue error",
  "global.ReadableStreamDefaultReader.prototype":
    "[nodejs.util.inspect.custom] cancel closed constructor read readMany releaseLock",
  "global.ReferenceError.prototype": "constructor",
  "global.Reflect":
    "apply construct defineProperty deleteProperty get getOwnPropertyDescriptor getPrototypeOf has isExtensible ownKeys preventExtensions set setPrototypeOf",
  "global.RegExp":
    "$& $' $* $+ $1 $2 $3 $4 $5 $6 $7 $8 $9 $_ $` [Symbol.species] escape input lastMatch lastParen leftContext multiline prototype rightContext",
  "global.RegExp.prototype":
    "[Symbol.matchAll] [Symbol.match] [Symbol.replace] [Symbol.search] [Symbol.split] compile constructor dotAll exec flags global hasIndices ignoreCase multiline source sticky test toString unicode unicodeSets",
  "global.Request.prototype":
    "arrayBuffer blob body bodyUsed bytes cache clone constructor credentials destination formData headers integrity json method mode redirect referrer referrerPolicy signal text textStream url",
  "global.ResolveError.prototype":
    "[Symbol.toPrimitive] code column constructor importKind level line message position referrer requireStack specifier stack toJSON toString",
  "global.Response": "error json prototype redirect",
  "global.Response.prototype":
    "arrayBuffer blob body bodyUsed bytes clone constructor formData headers json ok redirected status statusText text textStream type url",
  "global.Set": "[Symbol.species] prototype",
  "global.Set.prototype":
    "[Symbol.iterator] add clear constructor delete difference entries forEach has intersection isDisjointFrom isSubsetOf isSupersetOf keys size symmetricDifference union values",
  "global.SharedArrayBuffer": "[Symbol.species] prototype",
  "global.SharedArrayBuffer.prototype": "byteLength constructor grow growable maxByteLength slice",
  "global.String": "fromCharCode fromCodePoint prototype raw",
  "global.String.prototype":
    "[Symbol.iterator] anchor at big blink bold charAt charCodeAt codePointAt concat constructor endsWith fixed fontcolor fontsize includes indexOf isWellFormed italics lastIndexOf link localeCompare match matchAll normalize padEnd padStart repeat replace replaceAll search slice small split startsWith strike sub substr substring sup toLocaleLowerCase toLocaleUpperCase toLowerCase toString toUpperCase toWellFormed trim trimEnd trimLeft trimRight trimStart valueOf",
  "global.SubtleCrypto": "prototype supports",
  "global.SubtleCrypto.prototype":
    "constructor decapsulateBits decapsulateKey decrypt deriveBits deriveKey digest encapsulateBits encapsulateKey encrypt exportKey generateKey getPublicKey importKey sign unwrapKey verify wrapKey",
  "global.SuppressedError.prototype": "constructor",
  "global.Symbol": "for keyFor prototype",
  "global.Symbol.prototype": "[Symbol.toPrimitive] constructor description toString valueOf",
  "global.SyntaxError.prototype": "constructor",
  "global.Temporal":
    "Duration Instant Now PlainDate PlainDateTime PlainMonthDay PlainTime PlainYearMonth ZonedDateTime",
  "global.Temporal.Duration": "compare from prototype",
  "global.Temporal.Duration.prototype":
    "abs add blank constructor days hours microseconds milliseconds minutes months nanoseconds negated round seconds sign subtract toJSON toLocaleString toString total valueOf weeks with years",
  "global.Temporal.Instant": "compare from fromEpochMilliseconds fromEpochNanoseconds prototype",
  "global.Temporal.Instant.prototype":
    "add constructor epochMilliseconds epochNanoseconds equals round since subtract toJSON toLocaleString toString toZonedDateTimeISO until valueOf",
  "global.Temporal.Now": "instant plainDateISO plainDateTimeISO plainTimeISO timeZoneId zonedDateTimeISO",
  "global.Temporal.PlainDate": "compare from prototype",
  "global.Temporal.PlainDate.prototype":
    "add calendarId constructor day dayOfWeek dayOfYear daysInMonth daysInWeek daysInYear equals era eraYear inLeapYear month monthCode monthsInYear since subtract toJSON toLocaleString toPlainDateTime toPlainMonthDay toPlainYearMonth toString toZonedDateTime until valueOf weekOfYear with withCalendar year yearOfWeek",
  "global.Temporal.PlainDateTime": "compare from prototype",
  "global.Temporal.PlainDateTime.prototype":
    "add calendarId constructor day dayOfWeek dayOfYear daysInMonth daysInWeek daysInYear equals era eraYear hour inLeapYear microsecond millisecond minute month monthCode monthsInYear nanosecond round second since subtract toJSON toLocaleString toPlainDate toPlainTime toString toZonedDateTime until valueOf weekOfYear with withCalendar withPlainTime year yearOfWeek",
  "global.Temporal.PlainMonthDay": "from prototype",
  "global.Temporal.PlainMonthDay.prototype":
    "calendarId constructor day equals monthCode toJSON toLocaleString toPlainDate toString valueOf with",
  "global.Temporal.PlainTime": "compare from prototype",
  "global.Temporal.PlainTime.prototype":
    "add constructor equals hour microsecond millisecond minute nanosecond round second since subtract toJSON toLocaleString toString until valueOf with",
  "global.Temporal.PlainYearMonth": "compare from prototype",
  "global.Temporal.PlainYearMonth.prototype":
    "add calendarId constructor daysInMonth daysInYear equals era eraYear inLeapYear month monthCode monthsInYear since subtract toJSON toLocaleString toPlainDate toString until valueOf with year",
  "global.Temporal.ZonedDateTime": "compare from prototype",
  "global.Temporal.ZonedDateTime.prototype":
    "add calendarId constructor day dayOfWeek dayOfYear daysInMonth daysInWeek daysInYear epochMilliseconds epochNanoseconds equals era eraYear getTimeZoneTransition hour hoursInDay inLeapYear microsecond millisecond minute month monthCode monthsInYear nanosecond offset offsetNanoseconds round second since startOfDay subtract timeZoneId toInstant toJSON toLocaleString toPlainDate toPlainDateTime toPlainTime toString until valueOf weekOfYear with withCalendar withPlainTime withTimeZone year yearOfWeek",
  "global.TextDecoder.prototype": "constructor decode encoding fatal ignoreBOM",
  "global.TextDecoderStream.prototype":
    "[nodejs.util.inspect.custom] constructor encoding fatal ignoreBOM readable writable",
  "global.TextEncoder.prototype": "constructor encode encodeInto encoding",
  "global.TextEncoderStream.prototype": "[nodejs.util.inspect.custom] constructor encoding readable writable",
  "global.TransformStream.prototype": "[nodejs.util.inspect.custom] constructor readable writable",
  "global.TransformStreamDefaultController.prototype":
    "[nodejs.util.inspect.custom] constructor desiredSize enqueue error terminate",
  "global.TypeError.prototype": "constructor",
  "global.URIError.prototype": "constructor",
  "global.URL": "canParse createObjectURL parse prototype revokeObjectURL",
  "global.URL.prototype":
    "[nodejs.util.inspect.custom] constructor hash host hostname href origin password pathname port protocol search searchParams toJSON toString username",
  "global.URLPattern.prototype":
    "constructor exec hasRegExpGroups hash hostname password pathname port protocol search test username",
  "global.URLSearchParams.prototype":
    "[Symbol.iterator] [nodejs.util.inspect.custom] append constructor delete entries forEach get getAll has keys length set size sort toJSON toString values",
  "global.Uint16Array.prototype": "constructor",
  "global.Uint32Array.prototype": "constructor",
  "global.Uint8Array": "fromBase64 fromHex prototype",
  "global.Uint8Array.prototype": "constructor setFromBase64 setFromHex toBase64 toHex",
  "global.Uint8ClampedArray.prototype": "constructor",
  "global.WeakMap.prototype": "constructor delete get getOrInsert getOrInsertComputed has set",
  "global.WeakRef.prototype": "constructor deref",
  "global.WeakSet.prototype": "add constructor delete has",
  "global.WebSocket.prototype":
    "URL binaryType bufferedAmount close constructor extensions isPaused onclose onerror onmessage onopen pause ping pong protocol readyState resume send terminate url",
  "global.WritableStream.prototype": "[nodejs.util.inspect.custom] abort close constructor getWriter locked",
  "global.WritableStreamDefaultController.prototype": "[nodejs.util.inspect.custom] constructor error signal",
  "global.WritableStreamDefaultWriter.prototype":
    "[nodejs.util.inspect.custom] abort close closed constructor desiredSize ready releaseLock write",
  "global.console":
    "Console [Symbol.asyncIterator] _stderr _stdout assert clear count countReset debug dir dirxml error group groupCollapsed groupEnd info log profile profileEnd record recordEnd screenshot table takeHeapSnapshot time timeEnd timeLog timeStamp trace warn write",
  "global.console.Console": "[Symbol.hasInstance] prototype",
  "global.console.Console.prototype":
    "[kBindProperties] [kBindStreamsEager] [kBindStreamsLazy] [kFormatForStderr] [kFormatForStdout] [kGetInspectOptions] [kWriteToConsole] assert clear count countReset debug dir dirxml error group groupCollapsed groupEnd info log table time timeEnd timeLog trace warn",
  "global.fetch": "preconnect",
  "global.navigator": "hardwareConcurrency platform userAgent",
  "global.performance": "now",
  "global.setImmediate": "[nodejs.util.promisify.custom]",
  "global.setInterval": "[nodejs.util.promisify.custom]",
  "global.setTimeout": "[nodejs.util.promisify.custom]",
  http: "Agent ClientRequest CloseEvent IncomingMessage METHODS MessageEvent OutgoingMessage STATUS_CODES Server ServerResponse WebSocket createServer default get globalAgent maxHeaderSize request setGlobalProxyFromEnv setMaxIdleHTTPParsers validateHeaderName validateHeaderValue",
  http2:
    "ClientHttp2Session Http2ServerRequest Http2ServerResponse [::bunhttp2internals::] connect constants createSecureServer createServer default getDefaultSettings getPackedSettings getUnpackedSettings performServerHandshake",
  "http2.ClientHttp2Session": "connect prototype",
  "http2.ClientHttp2Session.[[Prototype]]": "prototype",
  "http2.ClientHttp2Session.prototype":
    "[::bunhttp2native::] alpnProtocol close closed connected connecting constructor destroy destroyed encrypted goaway localSettings originSet pendingSettingsAck ping ref remoteSettings request setLocalWindowSize setNextStreamID setTimeout settings socket state type unref",
  "http2.Http2ServerRequest.prototype":
    "_read aborted authority complete connection constructor headers httpVersion httpVersionMajor httpVersionMinor method rawHeaders rawTrailers scheme setTimeout socket stream trailers url",
  "http2.Http2ServerResponse.prototype":
    "[appendHeader] [begin-send] [setHeader] _header addTrailers appendHeader connection constructor cork createPushResponse destroy end finished flushHeaders getHeader getHeaderNames getHeaders hasHeader headersSent removeHeader sendDate setHeader setTimeout setTrailer socket statusCode statusMessage stream uncork writableCorked writableEnded writableFinished writableHighWaterMark writableLength writableNeedDrain writableObjectMode write writeContinue writeEarlyHints writeHead writeInformation",
  "http2.[::bunhttp2internals::]": "core util",
  "http2.[::bunhttp2internals::].core":
    "ClientHttp2Session ClientHttp2Stream Http2Session Http2Stream ServerHttp2Session ServerHttp2Stream",
  "http2.[::bunhttp2internals::].core.Http2Session.prototype":
    "[nodejs.rejection] constructor goawayCode goawayLastStreamID",
  "http2.[::bunhttp2internals::].core.Http2Stream.prototype":
    "[nodejs.rejection] [nodejs.util.inspect.custom] [setStreamId] _destroy _final _read _write _writev aborted bufferSize close closed constructor destroyed end endAfterHeaders headRequest id pending priority pushAllowed scheme sendTrailers sentHeaders sentInfoHeaders sentTrailers session setTimeout state",
  "http2.[::bunhttp2internals::].core.ServerHttp2Session.prototype":
    "[::bunhttp2native::] [releaseUnannouncedStream] alpnProtocol altsvc close closed connected connecting constructor destroy destroyed encrypted goaway localSettings origin originSet pendingSettingsAck ping ref remoteSettings server setLocalWindowSize setTimeout settings socket state type unref",
  "http2.[::bunhttp2internals::].core.ServerHttp2Stream.[[Prototype]]": "prototype",
  "http2.[::bunhttp2internals::].core.ServerHttp2Stream.prototype":
    "_final _write _writev additionalHeaders constructor pushStream respond respondWithFD respondWithFile",
  "http2.[::bunhttp2internals::].util":
    "NghttpError assertIsArray assertIsObject assertValidPseudoHeader assertWithinRange sessionName",
  "http2.[::bunhttp2internals::].util.NghttpError.prototype": "constructor toString",
  "http2.connect": "[nodejs.util.promisify.custom]",
  https: "Agent Server createServer default get globalAgent request",
  "https.Agent.[[Prototype]]": "prototype",
  "https.Agent.prototype": "_cacheSession _evictSession _getSession constructor createConnection getName",
  "https.Server.[[Prototype]]": "prototype",
  "https.Server.prototype": "constructor",
  "https.globalAgent": "_events _sessionCache freeSockets options requests sockets",
  "https.globalAgent._events": "free newListener",
  "https.globalAgent._sessionCache": "list map",
  "module.SourceMap.prototype": "constructor findEntry findOrigin lineLengths payload",
  "module.constants": "compileCacheStatus",
  net: "BlockList Server Socket SocketAddress Stream _normalizeArgs _setSimultaneousAccepts connect createConnection createServer default getDefaultAutoSelectFamily getDefaultAutoSelectFamilyAttemptTimeout isIP isIPv4 isIPv6 setDefaultAutoSelectFamily setDefaultAutoSelectFamilyAttemptTimeout",
  "net.BlockList": "isBlockList prototype",
  "net.BlockList.prototype": "addAddress addRange addSubnet check constructor rules",
  "net.Server.prototype":
    "[Symbol.asyncDispose] [kArmHandshakeTimeout] [kClusterFauxListen] [kRealListen] [nodejs.rejection] _emitCloseIfDrained address close constructor getConnections getsockname listen listening ref unref",
  "net.Socket.prototype":
    "[::bunUpgradeServerTLS::] [kAttach] [kCloseRawConnection] [kReinitializeHandle] [kUpgradeClientTLS] _bytesDispatched _connecting _destroy _final _getpeername _getsockname _onTimeout _read _reset _unrefTimer _write _writev address bufferSize bytesWritten connect constructor destroySoon end getTypeOfService localAddress localFamily localPort pause pending read readyState ref remoteAddress remoteFamily remotePort resetAndDestroy resume setKeepAlive setNoDelay setTimeout setTypeOfService unref",
  "net.SocketAddress": "isSocketAddress parse prototype",
  "net.SocketAddress.prototype": "address addrfamily constructor family flowlabel port toJSON",
  "node:process.allowedNodeEnvironmentFlags.[[Prototype]]":
    "[Symbol.iterator] add clear constructor delete entries forEach has keys size values",
  "node:process.allowedNodeEnvironmentFlags.[[Prototype]].values.[[Prototype]].prototype":
    "constructor next return throw",
  "node:process.finalization": "register registerBeforeExit unregister",
  "node:process.hrtime": "bigint",
  "node:process.memoryUsage": "rss",
  "node:process.report": "getReport writeReport",
  "node:sqlite.Session.prototype": "[Symbol.dispose] changeset close constructor patchset",
  "node:sqlite.StatementSync.prototype":
    "all columns constructor get iterate run setAllowBareNamedParameters setAllowUnknownNamedParameters setReadBigInts setReturnArrays",
  "node:test.assert":
    "Assert deepEqual deepStrictEqual doesNotMatch doesNotReject doesNotThrow equal fail fileSnapshot ifError match notDeepEqual notDeepStrictEqual notEqual notStrictEqual ok partialDeepStrictEqual register rejects snapshot strictEqual throws",
  "node:test.assert.Assert.prototype":
    "constructor deepEqual deepStrictEqual doesNotMatch doesNotReject doesNotThrow equal fail ifError match notDeepEqual notDeepStrictEqual notEqual notStrictEqual ok partialDeepStrictEqual rejects strictEqual throws",
  "node:test.describe": "only skip todo",
  "node:test.mock.[[Prototype]]": "constructor fn getter method module property reset restoreAll setter timers",
  "node:test.mock.[[Prototype]].constructor": "createFileScoped prototype",
  "node:test.snapshot": "setDefaultSnapshotSerializer setResolveSnapshotPath",
  os: "EOL arch availableParallelism constants cpus default endianness freemem getPriority homedir hostname loadavg machine networkInterfaces platform release setPriority tmpdir totalmem type uptime userInfo version",
  "os.arch": "[Symbol.toPrimitive]",
  "os.availableParallelism": "[Symbol.toPrimitive]",
  "os.endianness": "[Symbol.toPrimitive]",
  "os.freemem": "[Symbol.toPrimitive]",
  "os.homedir": "[Symbol.toPrimitive]",
  "os.hostname": "[Symbol.toPrimitive]",
  "os.machine": "[Symbol.toPrimitive]",
  "os.platform": "[Symbol.toPrimitive]",
  "os.release": "[Symbol.toPrimitive]",
  "os.tmpdir": "[Symbol.toPrimitive]",
  "os.totalmem": "[Symbol.toPrimitive]",
  "os.type": "[Symbol.toPrimitive]",
  "os.uptime": "[Symbol.toPrimitive]",
  "os.version": "[Symbol.toPrimitive]",
  path: "_makeLong basename default dirname extname format isAbsolute join matchesGlob normalize parse posix relative resolve toNamespacedPath win32",
  "path/posix":
    "_makeLong basename default dirname extname format isAbsolute join matchesGlob normalize parse posix relative resolve toNamespacedPath win32",
  "path/posix.win32":
    "_makeLong basename dirname extname format isAbsolute join matchesGlob normalize parse posix relative resolve toNamespacedPath win32",
  "path/win32":
    "_makeLong basename default dirname extname format isAbsolute join matchesGlob normalize parse posix relative resolve toNamespacedPath win32",
  perf_hooks:
    "Performance PerformanceEntry PerformanceMark PerformanceMeasure PerformanceNodeTiming PerformanceObserver PerformanceObserverEntryList PerformanceResourceTiming constants createHistogram default eventLoopUtilization monitorEventLoopDelay performance timerify",
  "perf_hooks.PerformanceNodeTiming.prototype": "constructor duration entryType name startTime toJSON",
  "perf_hooks.PerformanceObserver": "prototype supportedEntryTypes",
  "perf_hooks.PerformanceObserver.prototype": "constructor disconnect observe",
  "process.[[Prototype]]":
    "addListener constructor emit eventNames getMaxListeners listenerCount listeners off on once prependListener prependOnceListener rawListeners removeAllListeners removeListener setMaxListeners",
  punycode: "decode default encode toASCII toUnicode ucs2",
  "punycode.ucs2": "decode encode",
  querystring: "decode default encode escape parse stringify unescape unescapeBuffer",
  readline:
    "Interface [__BUN_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED__] clearLine clearScreenDown createInterface cursorTo default emitKeypressEvents moveCursor promises",
  "readline.Interface.[[Prototype]]": "prototype",
  "readline.Interface.[[Prototype]].[[Prototype]]": "prototype",
  "readline.Interface.[[Prototype]].prototype":
    "[Symbol.asyncIterator] [Symbol.dispose] [_addHistory] [_addNewLineOnTTY] [_beforeEdit] [_deleteLeft] [_deleteLineLeft] [_deleteLineRight] [_deleteRight] [_deleteWordLeft] [_deleteWordRight] [_getDisplayPos] [_historyNext] [_historyPrev] [_insertString] [_line] [_moveCursor] [_moveDownOrHistoryNext] [_moveUpOrHistoryPrev] [_multilineMove] [_normalWrite] [_onLine] [_pushToKillRing] [_pushToUndoStack] [_redo] [_refreshLine] [_restorePreviousState] [_savePreviousState] [_setLine] [_setRawMode] [_tabComplete] [_tabCompleter] [_ttyWrite] [_undo] [_wordLeft] [_wordRight] [_writeToOutput] [_yankPop] [_yank] [kQuestionCancel] [kQuestion] clearLine close columns constructor getCursorPos getPrompt pause prompt resume setPrompt setupHistoryManager write",
  "readline.Interface.[[Prototype]].prototype.[[Prototype]]": "constructor",
  "readline.Interface.prototype":
    "[_addHistory] [_deleteLeft] [_deleteLineLeft] [_deleteLineRight] [_deleteRight] [_deleteWordLeft] [_deleteWordRight] [_getDisplayPos] [_historyNext] [_historyPrev] [_insertString] [_line] [_moveCursor] [_normalWrite] [_onLine] [_refreshLine] [_setRawMode] [_tabComplete] [_ttyWrite] [_wordLeft] [_wordRight] [_writeToOutput] _addHistory _decoder _deleteLeft _deleteLineLeft _deleteLineRight _deleteRight _deleteWordLeft _deleteWordRight _getCursorPos _getDisplayPos _historyNext _historyPrev _insertString _line _line_buffer _moveCursor _normalWrite _oldPrompt _onLine _previousKey _prompt _questionCallback _refreshLine _sawKeyPress _sawReturnAt _setRawMode _tabComplete _ttyWrite _wordLeft _wordRight _writeToOutput constructor question",
  "readline.Interface.prototype.question": "[nodejs.util.promisify.custom]",
  "readline.[__BUN_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED__]": "CSI utils",
  "readline.[__BUN_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED__].utils": "getStringWidth stripVTControlCharacters",
  "readline.promises": "Interface Readline createInterface",
  "readline/promises": "Interface Readline createInterface default",
  "readline/promises.Interface.prototype": "constructor question",
  "readline/promises.Readline.prototype": "clearLine clearScreenDown commit constructor cursorTo moveCursor rollback",
  stream:
    "Duplex PassThrough Readable Stream Transform Writable _isArrayBufferView _isUint8Array _uint8ArrayToBuffer addAbortSignal compose default destroy duplexPair eos finished getDefaultHighWaterMark isDestroyed isDisturbed isErrored isReadable isWritable pipeline promises setDefaultHighWaterMark",
  "stream/consumers": "arrayBuffer blob buffer bytes default json text",
  "stream/promises": "default finished pipeline",
  "stream/web":
    "ByteLengthQueuingStrategy CompressionStream CountQueuingStrategy DecompressionStream ReadableByteStreamController ReadableStream ReadableStreamBYOBReader ReadableStreamBYOBRequest ReadableStreamDefaultController ReadableStreamDefaultReader TextDecoderStream TextEncoderStream TransformStream TransformStreamDefaultController WritableStream WritableStreamDefaultController WritableStreamDefaultWriter default",
  string_decoder: "StringDecoder default",
  "string_decoder.StringDecoder.prototype": "constructor encoding end lastChar lastNeed lastTotal text write",
  sys: "MIMEParams MIMEType TextDecoder TextEncoder _errnoException _extend aborted callbackify convertProcessSignalToExitCode debug debuglog default deprecate format formatWithOptions getCallSites getSystemErrorMap getSystemErrorMessage getSystemErrorName inherits inspect isArray isBoolean isBuffer isDate isDeepStrictEqual isError isFunction isNull isNullOrUndefined isNumber isObject isPrimitive isRegExp isString isSymbol isUndefined log parseArgs parseEnv promisify setTraceSigInt stripVTControlCharacters styleText toUSVString types",
  "sys.MIMEParams.prototype": "[Symbol.iterator] constructor delete entries get has keys set toJSON toString values",
  "sys.MIMEType.prototype": "constructor essence params subtype toJSON toString type",
  "sys.inspect": "colors defaultOptions replDefaults styles",
  "sys.inspect.colors":
    "bgBlack bgBlackBright bgBlue bgBlueBright bgCyan bgCyanBright bgGray bgGreen bgGreenBright bgGrey bgMagenta bgMagentaBright bgRed bgRedBright bgWhite bgWhiteBright bgYellow bgYellowBright black blackBright blink blue blueBright bold conceal crossedOut crossedout cyan cyanBright dim doubleUnderline doubleunderline faint framed gray green greenBright grey hidden inverse italic magenta magentaBright overlined red redBright reset strikeThrough strikethrough swapColors swapcolors underline white whiteBright yellow yellowBright",
  "sys.inspect.styles": "regexp",
  "sys.inspect.styles.regexp": "colors",
  "sys.types":
    "isAnyArrayBuffer isArgumentsObject isArrayBuffer isArrayBufferView isAsyncFunction isBigInt64Array isBigIntObject isBigUint64Array isBooleanObject isBoxedPrimitive isCryptoKey isDataView isDate isEventTarget isExternal isFloat16Array isFloat32Array isFloat64Array isGeneratorFunction isGeneratorObject isInt16Array isInt32Array isInt8Array isKeyObject isMap isMapIterator isModuleNamespaceObject isNativeError isNumberObject isPromise isProxy isRegExp isSet isSetIterator isSharedArrayBuffer isStringObject isSymbolObject isTypedArray isUint16Array isUint32Array isUint8Array isUint8ClampedArray isWeakMap isWeakSet",
  timers:
    "active clearImmediate clearInterval clearTimeout default enroll promises setImmediate setInterval setTimeout unenroll",
  "timers.promises": "scheduler setImmediate setInterval setTimeout",
  "timers/promises": "default scheduler setImmediate setInterval setTimeout",
  "timers/promises.scheduler": "wait yield",
  tls: "DEFAULT_CIPHERS DEFAULT_ECDH_CURVE DEFAULT_MAX_VERSION DEFAULT_MIN_VERSION SecureContext Server TLSSocket checkServerIdentity connect convertALPNProtocols createSecureContext createServer default getCACertificates getCiphers parseCertString rootCertificates setDefaultCACertificates",
  trace_events: "createTracing default getEnabledCategories",
  tty: "ReadStream WriteStream default isatty",
  "tty.ReadStream.[[Prototype]]": "prototype",
  undici:
    "Agent BalancedPool Client CloseEvent DecoratorHandler Dispatcher EnvHttpProxyAgent ErrorEvent EventSource File FileReader FormData Headers MessageEvent MockAgent MockClient MockPool Pool ProxyAgent RedirectHandler Request Response RetryAgent RetryHandler WebSocket buildConnector caches connect createRedirectInterceptor default deleteCookie errors fetch getCookies getGlobalDispatcher getGlobalOrigin getSetCookies interceptors mockErrors parseMIMEType ping pipeline request serializeAMimeType setCookie setGlobalDispatcher setGlobalOrigin stream upgrade util",
  "undici.Agent.[[Prototype]]": "prototype",
  "undici.Agent.prototype.[[Prototype]]": "constructor",
  "undici.Client.prototype": "constructor request",
  "undici.EnvHttpProxyAgent.[[Prototype]]": "prototype",
  "undici.EnvHttpProxyAgent.prototype.[[Prototype]]": "constructor",
  "undici.Pool.prototype": "constructor request",
  "undici.WebSocket.[[Prototype]]": "prototype",
  "undici.errors":
    "AbortError BalancedPoolMissingUpstreamError BodyTimeoutError ClientClosedError ClientDestroyedError ConnectTimeoutError HTTPParserError HeadersOverflowError HeadersTimeoutError InformationalError InvalidArgumentError InvalidReturnValueError NotSupportedError RequestAbortedError RequestContentLengthMismatchError RequestRetryError ResponseContentLengthMismatchError ResponseExceededMaxSizeError ResponseStatusCodeError SecureProxyConnectionError SocketError UndiciError",
  "undici.errors.AbortError.[[Prototype]]": "prototype",
  "undici.errors.AbortError.prototype.[[Prototype]]": "constructor",
  "undici.errors.RequestAbortedError.[[Prototype]]": "prototype",
  "undici.errors.RequestAbortedError.prototype.[[Prototype]]": "constructor",
  "undici.interceptors": "dump redirect retry",
  "undici.util": "headerNameToString parseHeaders",
  url: "URL URLPattern URLSearchParams Url default domainToASCII domainToUnicode fileURLToPath fileURLToPathBuffer format parse pathToFileURL resolve resolveObject urlToHttpOptions",
  "url.Url.prototype": "format parse parseHost resolve resolveObject",
  "util/types":
    "default isAnyArrayBuffer isArgumentsObject isArrayBuffer isArrayBufferView isAsyncFunction isBigInt64Array isBigIntObject isBigUint64Array isBooleanObject isBoxedPrimitive isCryptoKey isDataView isDate isEventTarget isExternal isFloat16Array isFloat32Array isFloat64Array isGeneratorFunction isGeneratorObject isInt16Array isInt32Array isInt8Array isKeyObject isMap isMapIterator isModuleNamespaceObject isNativeError isNumberObject isPromise isProxy isRegExp isSet isSetIterator isSharedArrayBuffer isStringObject isSymbolObject isTypedArray isUint16Array isUint32Array isUint8Array isUint8ClampedArray isWeakMap isWeakSet",
  v8: "DefaultDeserializer DefaultSerializer Deserializer GCProfiler Serializer cachedDataVersionTag default deserialize getCppHeapStatistics getHeapCodeStatistics getHeapSnapshot getHeapSpaceStatistics getHeapStatistics isStringOneByteRepresentation promiseHooks serialize setFlagsFromString setHeapSnapshotNearHeapLimit startupSnapshot stopCoverage takeCoverage writeHeapSnapshot",
  "v8.DefaultDeserializer.[[Prototype]]": "prototype",
  "v8.DefaultDeserializer.prototype.[[Prototype]]": "constructor",
  "v8.DefaultSerializer.[[Prototype]]": "prototype",
  "v8.DefaultSerializer.prototype.[[Prototype]]": "constructor",
  "v8.GCProfiler.prototype": "[Symbol.dispose] constructor start stop",
  "v8.promiseHooks": "createHook onAfter onBefore onInit onSettled",
  "v8.startupSnapshot": "addDeserializeCallback addSerializeCallback isBuildingSnapshot setDeserializeMainFunction",
  "worker_threads.postMessageToThread.[[Prototype]].constructor.[[Prototype]]": "prototype",
  ws: "Receiver Sender Server WebSocket WebSocketServer createWebSocketStream default extension subprotocol",
  "ws.Server.prototype": "address close completeUpgrade constructor handleUpgrade shouldHandle",
  "ws.WebSocket":
    "Receiver Sender Server WebSocket WebSocketServer createWebSocketStream extension prototype subprotocol",
  "ws.WebSocket.prototype":
    "addEventListener binaryType bufferedAmount close constructor emitClose extensions isPaused onclose onerror onmessage onopen pause ping pong protocol readyState removeEventListener resume send setSocket terminate url",
  "ws.extension": "format parse",
  "ws.subprotocol": "parse",
  zlib: "BrotliCompress BrotliDecompress Deflate DeflateRaw Gunzip Gzip Inflate InflateRaw Unzip ZstdCompress ZstdDecompress brotliCompress brotliCompressSync brotliDecompress brotliDecompressSync codes constants crc32 createBrotliCompress createBrotliDecompress createDeflate createDeflateRaw createGunzip createGzip createInflate createInflateRaw createUnzip createZstdCompress createZstdDecompress default deflate deflateRaw deflateRawSync deflateSync gunzip gunzipSync gzip gzipSync inflate inflateRaw inflateRawSync inflateSync unzip unzipSync zstdCompress zstdCompressSync zstdDecompress zstdDecompressSync",
  "zlib.BrotliCompress.[[Prototype]]": "prototype",
  "zlib.BrotliCompress.prototype.[[Prototype]]": "[kFlushBound] constructor",
  "zlib.Deflate.[[Prototype]]": "prototype",
  "zlib.Deflate.prototype.[[Prototype]]": "constructor params",
  "zlib.Deflate.prototype.[[Prototype]].constructor.[[Prototype]]": "prototype",
  "zlib.Deflate.prototype.[[Prototype]].constructor.[[Prototype]].prototype":
    "[kFlushBound] _closed _destroy _final _flush _processChunk _transform bytesRead close constructor flush reset",
  "zlib.ZstdCompress.[[Prototype]]": "prototype",
  "zlib.ZstdCompress.prototype.[[Prototype]]": "[kFlushBound] constructor",
}

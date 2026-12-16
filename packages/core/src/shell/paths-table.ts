// Bash readers whose operands still count when the read-only check refuses the command.
export const READ_CLASS: Record<string, string[]> = {
  ...Object.fromEntries([
    "ls find cat head tail sort uniq wc cut paste column tr stat awk strings hexdump od nl jq",
    "tac rev fold expand unexpand fmt comm cmp tsort pr df realpath readlink test lsof less more more.com xxd",
    "sha256sum sha1sum md5sum sha224sum sha384sum sha512sum b2sum cksum sum zcat bat iconv",
  ].flatMap((group) => group.split(" ").map((name) => [name, []]))),
  base64: ["-i", "--input"],
  date: ["-r", "--reference"],
  diff: ["-X", "--exclude-from", "--from-file", "--to-file"],
  du: ["-X", "--exclude-from"],
  fd: ["--ignore-file", "--search-path", "--base-directory"],
  fdfind: ["--ignore-file", "--search-path", "--base-directory"],
  file: ["-f", "-m", "--magic-file"],
  grep: ["-f", "--file", "--exclude-from"],
  man: ["-l"],
  pgrep: ["-F", "--pidfile"],
  rg: ["-f"],
  tree: ["--hintro", "--houtro", "--gitfile", "--infofile"],
}

export const NATIVE_READERS: Record<string, string[]> = {
  findstr: ["/G:", "/D:", "/F:"],
  tree: [],
  file: [],
}

// PowerShell readers need only the names and aliases of path parameters. Other words can still match a deny.
const pathReader = { paths: ["Path", "LiteralPath|LP|PSPath"], positional: true }
const fileReader = { paths: ["FilePath", "LiteralPath|LP|PSPath"], positional: true }

export const READERS: Record<string, { paths: string[]; positional: boolean; default?: string }> = {
  "get-content": pathReader,
  "set-location": pathReader,
  "push-location": pathReader,
  "select-string": pathReader,
  "get-childitem": { ...pathReader, default: "." },
  "get-item": pathReader,
  "get-itemproperty": pathReader,
  "get-itempropertyvalue": pathReader,
  "test-path": pathReader,
  "resolve-path": pathReader,
  "convert-path": pathReader,
  "get-filehash": pathReader,
  "get-acl": pathReader,
  "format-hex": pathReader,
  "import-csv": pathReader,
  "import-clixml": pathReader,
  "import-powershelldatafile": pathReader,
  "import-alias": pathReader,
  "select-xml": pathReader,
  "get-winevent": { paths: ["Path|PSPath"], positional: false },
  "get-authenticodesignature": fileReader,
  "get-pfxcertificate": fileReader,
  "invoke-item": pathReader,
  "unblock-file": pathReader,
  "test-json": { ...pathReader, positional: false },
}

// The cmdlets whose arguments name files, with the parameters PowerShell defines for each. The tests compare this table with
// what real hosts record (test/shell-analysis/record-cmdlets.ts), so a parameter that a host adds is noticed. A name lists
// its aliases after `|`. `paths` carry the access each value gets; `leaf` is a name that must stay in one folder level;
// `sibling` is a new name for an existing item; `positional` lists the parameters in the order bare arguments bind to them.
// A parameter that is not here makes the command unvalidatable.
export type Entry = {
  paths: string[]
  leaf?: string[]
  sibling?: string[]
  switches: string
  values: string
  positional: string[]
  /** The cmdlet writes a file only when one of its path parameters is given. */
  onlyWithPath?: true
}

export const CMDLETS: Record<string, Entry> = {
  "set-content": {
    paths: ["Path write","LiteralPath|LP|PSPath write"],
    switches: "PassThru Force NoNewline AsByteStream",
    values: "Value Filter Include Exclude Credential Encoding Stream",
    positional: ["Path","Value"],
  },
  "add-content": {
    paths: ["Path write","LiteralPath|LP|PSPath write"],
    switches: "PassThru Force NoNewline AsByteStream",
    values: "Value Filter Include Exclude Credential Encoding Stream",
    positional: ["Path","Value"],
  },
  "clear-content": {
    paths: ["Path write","LiteralPath|LP|PSPath write"],
    switches: "Force",
    values: "Filter Include Exclude Credential Stream",
    positional: ["Path"],
  },
  "remove-item": {
    paths: ["Path remove","LiteralPath|LP|PSPath remove"],
    switches: "Recurse Force",
    values: "Filter Include Exclude Credential Stream",
    positional: ["Path"],
  },
  "out-file": {
    paths: ["FilePath|Path write","LiteralPath|LP|PSPath write"],
    switches: "Append Force NoClobber|NoOverwrite NoNewline",
    values: "Encoding Width InputObject",
    positional: ["FilePath","Encoding"],
  },
  "tee-object": {
    paths: ["FilePath|Path write","LiteralPath|LP|PSPath write"],
    switches: "Append",
    values: "InputObject Variable Encoding",
    positional: ["FilePath"],
  },
  "export-csv": {
    paths: ["Path write","LiteralPath|LP|PSPath write"],
    switches: "Force NoClobber|NoOverwrite Append UseCulture NoTypeInformation|NTI IncludeTypeInformation|ITI NoHeader",
    values: "InputObject Encoding Delimiter QuoteFields|QF UseQuotes|UQ",
    positional: ["Path","Delimiter"],
  },
  "export-clixml": {
    paths: ["Path write","LiteralPath|LP|PSPath write"],
    switches: "Force NoClobber|NoOverwrite",
    values: "Depth InputObject Encoding",
    positional: ["Path"],
  },
  "new-item": {
    paths: ["Path create"],
    leaf: ["Name"],
    switches: "Force",
    values: "ItemType|Type Value|Target Credential",
    positional: ["Path"],
  },
  "copy-item": {
    paths: ["Path source","LiteralPath|LP|PSPath source","Destination write"],
    switches: "Container Force Recurse PassThru",
    values: "Filter Include Exclude Credential FromSession ToSession",
    positional: ["Path","Destination"],
  },
  "move-item": {
    paths: ["Path remove","LiteralPath|LP|PSPath remove","Destination write"],
    switches: "Force PassThru",
    values: "Filter Include Exclude Credential",
    positional: ["Path","Destination"],
  },
  "rename-item": {
    paths: ["Path remove","LiteralPath|LP|PSPath remove"],
    sibling: ["NewName"],
    switches: "Force PassThru",
    values: "Credential",
    positional: ["Path","NewName"],
  },
  "set-item": {
    paths: ["Path write","LiteralPath|LP|PSPath write"],
    switches: "Force PassThru",
    values: "Value Filter Include Exclude Credential",
    positional: ["Path","Value"],
  },
  "clear-item": {
    paths: ["Path write","LiteralPath|LP|PSPath write"],
    switches: "Force",
    values: "Filter Include Exclude Credential",
    positional: ["Path"],
  },
  "set-itemproperty": {
    paths: ["Path write","LiteralPath|LP|PSPath write"],
    switches: "PassThru Force",
    values: "Name|PSProperty Value InputObject Filter Include Exclude Credential",
    positional: ["Path","Name","Value"],
  },
  "new-itemproperty": {
    paths: ["Path write","LiteralPath|LP|PSPath write"],
    switches: "Force",
    values: "Name|PSProperty PropertyType|Type Value Filter Include Exclude Credential",
    positional: ["Path","Name"],
  },
  "remove-itemproperty": {
    paths: ["Path write","LiteralPath|LP|PSPath write"],
    switches: "Force",
    values: "Name|PSProperty Filter Include Exclude Credential",
    positional: ["Path","Name"],
  },
  "export-alias": {
    paths: ["Path write","LiteralPath|LP|PSPath write"],
    switches: "PassThru Append Force NoClobber|NoOverwrite",
    values: "Name As Description Scope",
    positional: ["Path","Name"],
  },
  "expand-archive": {
    paths: ["Path write","LiteralPath|PSPath write","DestinationPath write"],
    switches: "Force PassThru",
    values: "",
    positional: ["Path","DestinationPath"],
  },
  "compress-archive": {
    paths: ["Path write","LiteralPath|PSPath write","DestinationPath write"],
    switches: "Update Force PassThru",
    values: "CompressionLevel",
    positional: ["Path","DestinationPath"],
  },
  "invoke-webrequest": {
    paths: ["InFile source","OutFile write"],
    switches: "UseBasicParsing UseDefaultCredentials DisableKeepAlive ProxyUseDefaultCredentials PassThru AllowUnencryptedAuthentication SkipCertificateCheck SkipHeaderValidation AllowInsecureRedirect PreserveAuthorizationOnRedirect PreserveHttpMethodOnRedirect NoProxy Resume SkipHttpErrorCheck",
    values: "Uri WebSession SessionVariable|SV Credential CertificateThumbprint Certificate UserAgent TimeoutSec Headers MaximumRedirection Method Proxy ProxyCredential Body ContentType TransferEncoding HttpVersion Authentication SslProtocol Token ConnectionTimeoutSeconds|TimeoutSec OperationTimeoutSeconds MaximumRetryCount RetryIntervalSec CustomMethod|CM UnixSocket Form",
    positional: ["Uri"],
    onlyWithPath: true,
  },
  "invoke-restmethod": {
    paths: ["InFile source","OutFile write"],
    switches: "UseBasicParsing UseDefaultCredentials DisableKeepAlive ProxyUseDefaultCredentials PassThru FollowRelLink|FL AllowUnencryptedAuthentication SkipCertificateCheck SkipHeaderValidation AllowInsecureRedirect PreserveAuthorizationOnRedirect PreserveHttpMethodOnRedirect NoProxy Resume SkipHttpErrorCheck",
    values: "Method Uri WebSession SessionVariable|SV Credential CertificateThumbprint Certificate UserAgent TimeoutSec Headers MaximumRedirection Proxy ProxyCredential Body ContentType TransferEncoding MaximumFollowRelLink|ML ResponseHeadersVariable|RHV StatusCodeVariable HttpVersion Authentication SslProtocol Token ConnectionTimeoutSeconds|TimeoutSec OperationTimeoutSeconds MaximumRetryCount RetryIntervalSec CustomMethod|CM UnixSocket Form",
    positional: ["Uri"],
    onlyWithPath: true,
  },
  "set-location": {
    paths: ["Path chdir","LiteralPath|LP|PSPath chdir"],
    switches: "PassThru",
    values: "StackName",
    positional: ["Path"],
  },
  "push-location": {
    paths: ["Path chdir","LiteralPath|LP|PSPath chdir"],
    switches: "PassThru",
    values: "StackName",
    positional: ["Path"],
  },
  "pop-location": {
    paths: [],
    switches: "PassThru",
    values: "StackName",
    positional: [],
  },
  "new-psdrive": {
    paths: [],
    switches: "Persist",
    values: "Name PSProvider Root Description Scope Credential",
    positional: ["Name","PSProvider","Root"],
  },
}

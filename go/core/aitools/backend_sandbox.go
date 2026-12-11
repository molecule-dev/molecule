package aitools

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

const (
	sandboxMaxEnvelope = 24_000
	sandboxWriteMark   = "MOL_FILE_WRITTEN\n"
	sandboxNoWriteMark = "MOL_FILE_NOT_WRITTEN\n"
	sandboxRefusedMark = "MOL_FILE_REFUSED\n"
	sandboxReadScript  = `const fs=require('fs'),cp=require('child_process');const p=process.argv[1],root=process.argv[2];let realPath='';if(root){const r=cp.spawnSync('readlink',['-f',p],{encoding:'utf8'});realPath=(r.status===0?r.stdout:p).trim()}let out={realPath};if(!root||!realPath||realPath===root||realPath.startsWith(root==='/'?'/':root+'/')){try{if(fs.statSync(p).size<=24000){const content=fs.readFileSync(p,'utf8');if(content.charCodeAt(0)!==65279&&Buffer.byteLength(JSON.stringify({realPath,content}))<=24000)out={realPath,content}}}catch(e){if(e.code==='ENOENT'||e.code==='ENOTDIR')out.content=null;}}process.stdout.write(JSON.stringify(out))`
	sandboxWriteScript = `const fs=require('fs'),cp=require('child_process'),path=require('path');const r=JSON.parse(Buffer.from(process.argv[1],'base64').toString('utf8'));try{fs.mkdirSync(path.dirname(r.path),{recursive:true});fs.writeFileSync(r.path,r.content,'utf8')}catch(e){process.stdout.write('MOL_FILE_NOT_WRITTEN\n');process.exit(1)}process.stdout.write('MOL_FILE_WRITTEN\n');const c=cp.spawnSync('sh',['-c',r.command],{cwd:path.dirname(r.path),encoding:'utf8',timeout:15000,maxBuffer:10*1024*1024});process.stdout.write(JSON.stringify({stdout:c.stdout||'',stderr:c.stderr||'',exitCode:c.status??1}))`
	sandboxReplaceScpt = `const fs=require('fs'),cp=require('child_process'),path=require('path');const r=JSON.parse(Buffer.from(process.argv[1],'base64').toString('utf8'));const p=r.path,root=r.root;let realPath='';if(root){const x=cp.spawnSync('readlink',['-f',p],{encoding:'utf8'});realPath=(x.status===0?x.stdout:p).trim()}if(root&&realPath&&realPath!==root&&!realPath.startsWith(root==='/'?'/':root+'/')){process.stdout.write('MOL_FILE_REFUSED\n'+JSON.stringify({realPath}));process.exit(0)}let old;try{if(fs.statSync(p).size<=22000){const t=fs.readFileSync(p,'utf8');if(t.charCodeAt(0)!==65279&&Buffer.byteLength(JSON.stringify({realPath,oldContent:t}))<=22000)old=t}}catch(e){if(e.code==='ENOENT'||e.code==='ENOTDIR')old=null}if(old===undefined){process.stdout.write('MOL_FILE_NOT_WRITTEN\n');process.exit(0)}try{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,r.content,'utf8')}catch(e){process.stdout.write('MOL_FILE_NOT_WRITTEN\n');process.exit(1)}process.stdout.write('MOL_FILE_WRITTEN\n'+JSON.stringify({realPath,oldContent:old})+'\n');if(r.command){const c=cp.spawnSync('sh',['-c',r.command],{cwd:path.dirname(p),encoding:'utf8',timeout:15000,maxBuffer:10*1024*1024});process.stdout.write(JSON.stringify({stdout:c.stdout||'',stderr:c.stderr||'',exitCode:c.status??1}))}`
	artifactCopyScript = `const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');const input=JSON.parse(Buffer.from(process.argv[1],'base64').toString('utf8'));const digest=crypto.createHash('sha256').update(JSON.stringify(input.report)).digest('hex');const cache=input.report.path+'.attachments-'+digest+'.json';function previous(){const value=JSON.parse(fs.readFileSync(cache,'utf8'));if(value.schema!==1||value.report.path!==input.report.path)throw Error('invalid artifact record');return value.report;}if(fs.existsSync(cache)){process.stdout.write(JSON.stringify(previous()));process.exit(0)}const directory=fs.mkdtempSync(input.report.path+'.attachments-');let bytes=0,omitted=0;const report=input.report;try{for(let i=0;i<report.failures.length;i++){const test=report.failures[i],kept=[];for(let j=0;j<test.attachments.length;j++){const attachment=test.attachments[j];let destination;try{if(!path.isAbsolute(attachment.path))throw Error('relative attachment');const before=fs.lstatSync(attachment.path);if(!before.isFile()||before.size>input.single||bytes+before.size>input.total)throw Error('artifact unavailable or over budget');const folder=path.join(directory,String(i));fs.mkdirSync(folder,{recursive:true,mode:0o700});let name=path.basename(attachment.path);if(name.length>100)name=crypto.createHash('sha256').update(name).digest('hex').slice(0,16)+path.extname(name).slice(0,12);destination=path.join(folder,name);if(fs.existsSync(destination))destination=path.join(folder,String(j)+'-'+name);fs.copyFileSync(attachment.path,destination,fs.constants.COPYFILE_EXCL);const after=fs.lstatSync(attachment.path);if(before.ino!==after.ino||before.size!==after.size||before.mtimeMs!==after.mtimeMs)throw Error('artifact changed while copying');fs.utimesSync(destination,before.atimeMs/1000,before.mtimeMs/1000);fs.chmodSync(destination,0o400);bytes+=before.size;kept.push({...attachment,path:destination});}catch(error){if(destination)fs.rmSync(destination,{force:true});omitted++}}test.attachments=kept;}report.artifactRetention={status:omitted?'partial':'retained',directory,omittedAttachments:omitted,bytes};const temporary=path.join(directory,'record.json');fs.writeFileSync(temporary,JSON.stringify({schema:1,report}),{mode:0o600,flag:'wx'});try{fs.linkSync(temporary,cache)}catch(error){if(error.code!=='EEXIST')throw error;const winner=previous();fs.rmSync(directory,{recursive:true,force:true});process.stdout.write(JSON.stringify(winner));process.exit(0);}fs.rmSync(temporary);process.stdout.write(JSON.stringify(report));}catch(error){fs.rmSync(directory,{recursive:true,force:true});throw error}`
)

var (
	sandboxNodeNotFoundRE = regexp.MustCompile(`node.*not found`)
	sandboxRandSuffixRE   = regexp.MustCompile(`^[A-Za-z0-9]{6}$`)
)

type sandboxFileOps struct {
	mu        sync.Mutex
	supported bool
	backend   ExecutionBackend
}

// SandboxFileOperations wraps an ExecutionBackend with single-round-trip file read,
// write-and-check, and replace-and-check batching over backend.Run, falling back cleanly
// when Node is unavailable or envelopes exceed 24 KiB.
func SandboxFileOperations(backend ExecutionBackend) BatchFileBackend {
	return &sandboxFileOps{backend: backend}
}

func parseBatchCheckResult(text string) *ExecResult {
	var raw struct {
		Stdout   *string `json:"stdout"`
		Stderr   *string `json:"stderr"`
		ExitCode *int    `json:"exitCode"`
	}
	if err := json.Unmarshal([]byte(text), &raw); err != nil {
		return nil
	}
	if raw.Stdout == nil || raw.Stderr == nil || raw.ExitCode == nil {
		return nil
	}
	return &ExecResult{
		Stdout:   *raw.Stdout,
		Stderr:   *raw.Stderr,
		ExitCode: *raw.ExitCode,
	}
}

func (ops *sandboxFileOps) isSupported() bool {
	ops.mu.Lock()
	defer ops.mu.Unlock()
	return ops.supported
}

func (ops *sandboxFileOps) setSupported(v bool) {
	ops.mu.Lock()
	ops.supported = v
	ops.mu.Unlock()
}

func (ops *sandboxFileOps) ReadFileForUpdate(ctx context.Context, path string, symlinkRoot string) (*ReadFileForUpdateResult, error) {
	q := ShellQuote(path)
	if !strings.HasPrefix(path, "/") {
		if symlinkRoot == "" {
			return &ReadFileForUpdateResult{RealPath: ""}, nil
		}
		checked, err := ops.backend.Run(ctx, fmt.Sprintf("readlink -f %s 2>/dev/null || echo %s", q, q), &ExecOptions{Timeout: 5000})
		if err != nil {
			return nil, err
		}
		return &ReadFileForUpdateResult{RealPath: strings.TrimSpace(checked.Stdout)}, nil
	}
	cmd := fmt.Sprintf("node -e %s %s %s", ShellQuote(sandboxReadScript), q, ShellQuote(symlinkRoot))
	res, err := ops.backend.Run(ctx, cmd, &ExecOptions{Timeout: 5000})
	if err == nil {
		var body map[string]json.RawMessage
		if json.Unmarshal([]byte(res.Stdout), &body) == nil {
			if rawRP, ok := body["realPath"]; ok {
				var realPath string
				if json.Unmarshal(rawRP, &realPath) == nil {
					ops.setSupported(true)
					out := &ReadFileForUpdateResult{RealPath: realPath}
					if rawContent, hasContent := body["content"]; hasContent {
						trimmed := strings.TrimSpace(string(rawContent))
						if trimmed == "null" {
							out.Content = nil
							out.ContentSet = true
						} else {
							var content string
							if json.Unmarshal(rawContent, &content) == nil {
								out.Content = &content
								out.ContentSet = true
							}
						}
					}
					return out, nil
				}
			}
		}
	}
	ops.setSupported(false)
	if symlinkRoot == "" {
		return &ReadFileForUpdateResult{RealPath: ""}, nil
	}
	checked, err := ops.backend.Run(ctx, fmt.Sprintf("readlink -f %s 2>/dev/null || echo %s", q, q), &ExecOptions{Timeout: 5000})
	if err != nil {
		return nil, err
	}
	return &ReadFileForUpdateResult{RealPath: strings.TrimSpace(checked.Stdout)}, nil
}

func (ops *sandboxFileOps) WriteFileAndCheck(ctx context.Context, path string, content string, command string) (*ExecResult, error) {
	if !strings.HasPrefix(path, "/") || !ops.isSupported() {
		return nil, nil
	}
	payload, err := json.Marshal(struct {
		Path    string `json:"path"`
		Content string `json:"content"`
		Command string `json:"command"`
	}{Path: path, Content: content, Command: command})
	if err != nil {
		return nil, nil
	}
	req := base64.StdEncoding.EncodeToString(payload)
	if len(req) > sandboxMaxEnvelope {
		return nil, nil
	}
	res, err := ops.backend.Run(
		ctx,
		fmt.Sprintf("node -e %s %s", ShellQuote(sandboxWriteScript), ShellQuote(req)),
		&ExecOptions{Cwd: ops.backend.ProjectRoot(), Timeout: 20_000},
	)
	if err != nil {
		return nil, err
	}
	if !strings.HasPrefix(res.Stdout, sandboxWriteMark) {
		if strings.HasPrefix(res.Stdout, sandboxNoWriteMark) ||
			(res.ExitCode == 127 && sandboxNodeNotFoundRE.MatchString(res.Stderr)) {
			return nil, nil
		}
		return nil, errors.New("Sandbox file write returned no completion acknowledgement; not retrying an uncertain write")
	}
	if check := parseBatchCheckResult(res.Stdout[len(sandboxWriteMark):]); check != nil {
		return check, nil
	}
	dir := "/"
	if idx := strings.LastIndexByte(path, '/'); idx > 0 {
		dir = path[:idx]
	}
	rerun, err := ops.backend.Run(ctx, command, &ExecOptions{Cwd: dir, Timeout: 15_000})
	if err != nil {
		return &ExecResult{Stdout: "", Stderr: "", ExitCode: 0}, nil
	}
	return &rerun, nil
}

func (ops *sandboxFileOps) ReplaceFileAndCheck(ctx context.Context, path string, content string, command string, symlinkRoot string) (*ReplaceFileAndCheckResult, error) {
	if !strings.HasPrefix(path, "/") || !ops.isSupported() {
		return nil, nil
	}
	var cmdPtr *string
	if command != "" {
		cmdPtr = &command
	}
	payload, err := json.Marshal(struct {
		Path    string  `json:"path"`
		Content string  `json:"content"`
		Command *string `json:"command"`
		Root    string  `json:"root"`
	}{Path: path, Content: content, Command: cmdPtr, Root: symlinkRoot})
	if err != nil {
		return nil, nil
	}
	req := base64.StdEncoding.EncodeToString(payload)
	if len(req) > sandboxMaxEnvelope {
		return nil, nil
	}
	res, err := ops.backend.Run(
		ctx,
		fmt.Sprintf("node -e %s %s", ShellQuote(sandboxReplaceScpt), ShellQuote(req)),
		&ExecOptions{Cwd: ops.backend.ProjectRoot(), Timeout: 20_000},
	)
	if err != nil {
		return nil, err
	}
	if strings.HasPrefix(res.Stdout, sandboxRefusedMark) {
		var body struct {
			RealPath *string `json:"realPath"`
		}
		if json.Unmarshal([]byte(res.Stdout[len(sandboxRefusedMark):]), &body) == nil && body.RealPath != nil {
			return &ReplaceFileAndCheckResult{RealPath: *body.RealPath, Refused: true}, nil
		}
		return nil, nil
	}
	if !strings.HasPrefix(res.Stdout, sandboxWriteMark) {
		if strings.HasPrefix(res.Stdout, sandboxNoWriteMark) {
			return nil, nil
		}
		if res.ExitCode == 127 && sandboxNodeNotFoundRE.MatchString(res.Stderr) {
			ops.setSupported(false)
			return nil, nil
		}
		return nil, errors.New("Sandbox file write returned no completion acknowledgement; not retrying an uncertain write")
	}
	rest := res.Stdout[len(sandboxWriteMark):]
	headLine := rest
	tailLine := ""
	hasNewline := false
	if nl := strings.IndexByte(rest, '\n'); nl >= 0 {
		headLine = rest[:nl]
		tailLine = rest[nl+1:]
		hasNewline = true
	}
	var head map[string]json.RawMessage
	if err := json.Unmarshal([]byte(headLine), &head); err != nil {
		return nil, errors.New("Sandbox file write was acknowledged without its previous text; not retrying an uncertain write")
	}
	rawRP, hasRP := head["realPath"]
	rawOld, hasOld := head["oldContent"]
	var realPath string
	if !hasRP || !hasOld || json.Unmarshal(rawRP, &realPath) != nil {
		return nil, errors.New("Sandbox file write was acknowledged without its previous text; not retrying an uncertain write")
	}
	var oldContent *string
	if strings.TrimSpace(string(rawOld)) != "null" {
		var old string
		if json.Unmarshal(rawOld, &old) != nil {
			return nil, errors.New("Sandbox file write was acknowledged without its previous text; not retrying an uncertain write")
		}
		oldContent = &old
	}
	var check *ExecResult
	if command != "" && hasNewline {
		check = parseBatchCheckResult(tailLine)
	}
	return &ReplaceFileAndCheckResult{
		RealPath:   realPath,
		Refused:    false,
		OldContent: oldContent,
		Check:      check,
	}, nil
}

type sandboxBackend struct {
	sandbox     codesandbox.Sandbox
	projectRoot string
	batch       BatchFileBackend
}

// CreateSandboxBackend bridges a codesandbox.Sandbox to ExecutionBackend (and BatchFileBackend).
// Default projectRoot is "/workspace" when omitted.
func CreateSandboxBackend(sandbox codesandbox.Sandbox, projectRoot ...string) ExecutionBackend {
	root := "/workspace"
	if len(projectRoot) > 0 && projectRoot[0] != "" {
		root = projectRoot[0]
	}
	sb := &sandboxBackend{
		sandbox:     sandbox,
		projectRoot: root,
	}
	sb.batch = SandboxFileOperations(sb)
	return sb
}

func (b *sandboxBackend) ProjectRoot() string { return b.projectRoot }
func (b *sandboxBackend) HostFS() bool        { return false }

func (b *sandboxBackend) ReadFile(ctx context.Context, path string) (string, error) {
	data, err := b.sandbox.ReadFile(ctx, path)
	if err != nil {
		return "", err
	}
	return string(data), nil
}

func (b *sandboxBackend) WriteFile(ctx context.Context, path string, content string) error {
	return b.sandbox.WriteFile(ctx, path, []byte(content))
}

func (b *sandboxBackend) DeleteFile(ctx context.Context, path string) error {
	return b.sandbox.DeleteFile(ctx, path)
}

func (b *sandboxBackend) ReadDir(ctx context.Context, path string) ([]BackendDirEntry, error) {
	entries, err := b.sandbox.ReadDir(ctx, path)
	if err != nil {
		return nil, err
	}
	out := make([]BackendDirEntry, len(entries))
	for i, e := range entries {
		typ := "file"
		if e.Directory {
			typ = "directory"
		}
		out[i] = BackendDirEntry{Name: e.Name, Type: typ}
	}
	return out, nil
}

func (b *sandboxBackend) Run(ctx context.Context, command string, opts *ExecOptions) (ExecResult, error) {
	anchored := command
	if opts != nil && opts.Cwd != "" {
		anchored = fmt.Sprintf("cd %s && %s", ShellQuote(opts.Cwd), command)
	}
	budgetSeconds := 0
	if opts != nil && opts.BudgetMS > 0 {
		budgetSeconds = max(1, int(math.Round(float64(opts.BudgetMS)/1000.0)))
	}
	fullCommand := anchored
	if budgetSeconds > 0 {
		fullCommand = fmt.Sprintf(
			`o=$(mktemp); e=$(mktemp); timeout -k 5 %d bash -c %s > "$o" 2> "$e" < /dev/null; c=$?; cat "$o"; cat "$e" >&2; rm -f "$o" "$e"; exit $c`,
			budgetSeconds, ShellQuote(anchored),
		)
	}
	var execOpts codesandbox.ExecOptions
	if opts != nil && opts.Timeout > 0 {
		execOpts.Timeout = time.Duration(opts.Timeout) * time.Millisecond
	}
	res, err := b.sandbox.Exec(ctx, fullCommand, execOpts)
	if err != nil {
		return ExecResult{}, err
	}
	return ExecResult{Stdout: res.Stdout, Stderr: res.Stderr, ExitCode: res.ExitCode}, nil
}

func (b *sandboxBackend) ReadFileForUpdate(ctx context.Context, path string, symlinkRoot string) (*ReadFileForUpdateResult, error) {
	return b.batch.ReadFileForUpdate(ctx, path, symlinkRoot)
}

func (b *sandboxBackend) WriteFileAndCheck(ctx context.Context, path string, content string, command string) (*ExecResult, error) {
	return b.batch.WriteFileAndCheck(ctx, path, content, command)
}

func (b *sandboxBackend) ReplaceFileAndCheck(ctx context.Context, path string, content string, command string, symlinkRoot string) (*ReplaceFileAndCheckResult, error) {
	return b.batch.ReplaceFileAndCheck(ctx, path, content, command, symlinkRoot)
}

// RetainPlaywrightArtifacts copies bounded attachments referenced in report into a
// per-call scratch directory beside report.Path using backend.Run (matching TS retainPlaywrightArtifacts).
func RetainPlaywrightArtifacts(ctx context.Context, backend ExecutionBackend, report PlaywrightRunReport) PlaywrightRunReport {
	totalAttachments := 0
	for _, f := range report.Failures {
		totalAttachments += len(f.Attachments)
	}
	if totalAttachments == 0 {
		return report
	}
	unavailable := func() PlaywrightRunReport {
		out := report
		out.Failures = make([]PlaywrightReportTest, len(report.Failures))
		for i, f := range report.Failures {
			f.Attachments = []PlaywrightReportAttachment{}
			out.Failures[i] = f
		}
		out.ArtifactRetention = &PlaywrightArtifactRetention{
			Status:             "unavailable",
			OmittedAttachments: totalAttachments,
			Bytes:              0,
		}
		return out
	}
	if backend == nil {
		return unavailable()
	}
	payload, err := json.Marshal(struct {
		Report PlaywrightRunReport `json:"report"`
		Single int                 `json:"single"`
		Total  int                 `json:"total"`
	}{
		Report: report,
		Single: MaxRetainedAttachmentBytes,
		Total:  MaxRetainedRunBytes,
	})
	if err != nil {
		return unavailable()
	}
	encoded := base64.StdEncoding.EncodeToString(payload)
	res, err := backend.Run(ctx, fmt.Sprintf("node -e %s %s", ShellQuote(artifactCopyScript), ShellQuote(encoded)), &ExecOptions{
		Timeout:  10_000,
		BudgetMS: 10_000,
	})
	if err != nil || res.ExitCode != 0 {
		return unavailable()
	}
	var retained PlaywrightRunReport
	if err := json.Unmarshal([]byte(res.Stdout), &retained); err != nil {
		return unavailable()
	}
	if retained.ArtifactRetention == nil {
		return unavailable()
	}
	dir := retained.ArtifactRetention.Directory
	prefix := report.Path + ".attachments-"
	if retained.Path != report.Path || !strings.HasPrefix(dir, prefix) || !sandboxRandSuffixRE.MatchString(dir[len(prefix):]) {
		return unavailable()
	}
	for _, f := range retained.Failures {
		for _, att := range f.Attachments {
			if !strings.HasPrefix(att.Path, dir+"/") {
				return unavailable()
			}
			for _, seg := range strings.Split(att.Path, "/") {
				if seg == ".." {
					return unavailable()
				}
			}
		}
	}
	return retained
}

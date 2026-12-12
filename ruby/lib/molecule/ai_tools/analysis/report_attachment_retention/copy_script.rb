# frozen_string_literal: true

Molecule::Core::AiTools::Analysis::ReportAttachmentRetention.const_set(:COPY_SCRIPT, <<~JS)
  const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
  const input=JSON.parse(Buffer.from(process.argv[1],'base64').toString('utf8'));
  const digest=crypto.createHash('sha256').update(JSON.stringify(input.report)).digest('hex');
  const cache=input.report.path+'.attachments-'+digest+'.json';
  function previous(){
    const value=JSON.parse(fs.readFileSync(cache,'utf8'));
    if(value.schema!==1||value.report.path!==input.report.path)throw Error('invalid artifact record');
    return value.report;
  }
  if(fs.existsSync(cache)){process.stdout.write(JSON.stringify(previous()));process.exit(0)}
  const directory=fs.mkdtempSync(input.report.path+'.attachments-');
  let bytes=0,omitted=0;
  const report=input.report;
  try{
    for(let i=0;i<report.failures.length;i++){
      const test=report.failures[i],kept=[];
      for(let j=0;j<test.attachments.length;j++){
        const attachment=test.attachments[j];
        let destination;
        try{
          if(!path.isAbsolute(attachment.path))throw Error('relative attachment');
          const before=fs.lstatSync(attachment.path);
          if(!before.isFile()||before.size>input.single||bytes+before.size>input.total)throw Error('artifact unavailable or over budget');
          const folder=path.join(directory,String(i));fs.mkdirSync(folder,{recursive:true,mode:0o700});
          let name=path.basename(attachment.path);
          if(name.length>100)name=crypto.createHash('sha256').update(name).digest('hex').slice(0,16)+path.extname(name).slice(0,12);
          destination=path.join(folder,name);
          if(fs.existsSync(destination))destination=path.join(folder,String(j)+'-'+name);
          fs.copyFileSync(attachment.path,destination,fs.constants.COPYFILE_EXCL);
          const after=fs.lstatSync(attachment.path);
          if(before.ino!==after.ino||before.size!==after.size||before.mtimeMs!==after.mtimeMs)throw Error('artifact changed while copying');
          fs.utimesSync(destination,before.atimeMs/1000,before.mtimeMs/1000);
          fs.chmodSync(destination,0o400);bytes+=before.size;
          kept.push({...attachment,path:destination});
        }catch(error){if(destination)fs.rmSync(destination,{force:true});omitted++}
      }
      test.attachments=kept;
    }
    report.artifactRetention={status:omitted?'partial':'retained',directory,omittedAttachments:omitted,bytes};
    const temporary=path.join(directory,'record.json');
    fs.writeFileSync(temporary,JSON.stringify({schema:1,report}),{mode:0o600,flag:'wx'});
    try{fs.linkSync(temporary,cache)}catch(error){
      if(error.code!=='EEXIST')throw error;
      const winner=previous();fs.rmSync(directory,{recursive:true,force:true});
      process.stdout.write(JSON.stringify(winner));process.exit(0);
    }
    fs.rmSync(temporary);process.stdout.write(JSON.stringify(report));
  }catch(error){fs.rmSync(directory,{recursive:true,force:true});throw error}
JS

import {readFile} from 'node:fs/promises';
import pg from 'pg';
const url=process.env.DATABASE_URL_UNPOOLED;
if(!url)throw Error('Use the direct development branch connection for migrations.');
const pool=new pg.Pool({connectionString:url});
try{
 await pool.query(await readFile(new URL('../sql/001_workspace_pass.sql',import.meta.url),'utf8'));
 console.log('Workspace pass schema installed.');
}finally{await pool.end();}

use std::{env, process::ExitCode};

use molecule_api_paracrine_file::cli;

#[tokio::main]
async fn main() -> ExitCode {
    let Ok(arguments) = env::args_os()
        .skip(1)
        .map(std::ffi::OsString::into_string)
        .collect::<Result<Vec<_>, _>>()
    else {
        eprintln!("paracrine arguments must be UTF-8 text");
        return ExitCode::FAILURE;
    };
    match cli::run(&arguments, None).await {
        Ok(lines) => {
            for line in lines {
                println!("{line}");
            }
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("{error}");
            ExitCode::from(error.exit_code())
        }
    }
}
